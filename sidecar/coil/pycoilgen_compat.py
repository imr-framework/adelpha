"""Narrow compatibility fixes for the installed pyCoilGen interconnection code.

Keep these in Adelpha, rather than modifying the gitignored solver environment.
"""
from __future__ import annotations


def bounded_open_loop(function):
    """A cut must leave some conductor outside its sphere, including tiny loops."""
    def wrapped(curve, center, diameter):
        import numpy as np
        center = np.asarray(center, dtype=float).reshape(3, 1)
        distances = np.linalg.norm(curve.v - center, axis=0)
        if not np.isfinite(distances).all() or distances.max() <= 1e-12:
            raise ValueError("Cannot connect a degenerate winding contour.")
        # The upstream exception conflates no intersection with an engulfed loop.
        # Limit the cut, not the loop: retain and evaluate every winding.
        diameter = min(float(diameter), float(distances.max()))
        return function(curve, center, diameter)
    return wrapped


def planar_group_cuts(group, center, mesh, b0, definition):
    """Intersect planar loops without upstream's row/column deduplication bug.

    Return high/low cuts in pyCoilGen's CutPosition format. Every cut is on an
    actual segment, with the same interpolation in physical and UV coordinates.
    """
    import numpy as np
    from pyCoilGen.sub_functions.data_structures import CutPosition, CutPoint
    from pyCoilGen.sub_functions.calc_mean_loop_normal import calc_mean_loop_normal

    normal = calc_mean_loop_normal(group, mesh)
    normal = normal / np.linalg.norm(normal)
    center = np.asarray(center)
    outer = group.loops[0].v
    direction = outer[:, np.argmin(np.linalg.norm(outer - center[:, None], axis=0))] - center
    direction -= normal * np.dot(direction, normal)
    if np.linalg.norm(direction) < 1e-12:
        direction = outer[:, 0] - outer[:, outer.shape[1] // 2]
    direction /= np.linalg.norm(direction)
    plane_normal = np.cross(direction, normal)
    cuts = []
    for loop in group.loops:
        if getattr(loop, "v", None) is None:
            raise ValueError("A winding loop is missing 3D coordinates.")
        if getattr(loop, "uv", None) is None:
            raise ValueError("A winding loop is missing surface coordinates.")
        candidates = []
        for index in range(loop.v.shape[1] - 1):
            a, b = loop.v[:, index], loop.v[:, index + 1]
            da, db = np.dot(a - center, plane_normal), np.dot(b - center, plane_normal)
            if abs(da - db) < 1e-14:
                continue
            t = da / (da - db)
            if -1e-10 <= t <= 1 + 1e-10:
                t = np.clip(t, 0, 1)
                point = a + t * (b - a)
                uv = loop.uv[:, index] + t * (loop.uv[:, index + 1] - loop.uv[:, index])
                if not any(np.linalg.norm(point - item[0]) < 1e-10 for item in candidates):
                    candidates.append((point, uv, index))
        if len(candidates) < 2:
            # Off-center nested loops can miss the plane. Use their actual
            # extreme vertices along the same cut direction, never synthetic cuts.
            projection = direction @ loop.v
            candidates = [(loop.v[:, i], loop.uv[:, i], min(i, loop.v.shape[1] - 2))
                          for i in (int(np.argmin(projection)), int(np.argmax(projection)))]
        candidates.sort(key=lambda item: np.dot(item[0], direction))
        low, high = candidates[0], candidates[-1]
        if np.linalg.norm(high[0] - low[0]) < 1e-12:
            raise ValueError("Cannot find distinct connection points on a winding contour.")
        cuts.append(CutPosition(
            cut_point=CutPoint(v=np.array([c[0] for c in candidates]),
                               uv=np.array([c[1] for c in candidates]),
                               segment_ind=[c[2] for c in candidates]),
            high_cut=CutPoint(v=high[0], uv=high[1], segment_ind=high[2]),
            low_cut=CutPoint(v=low[0], uv=low[1], segment_ind=low[2]),
        ))
    return cuts


def _track_vertices(track):
    import numpy as np

    vertices = getattr(track, "v", None)
    if vertices is None:
        return None
    points = np.asarray(vertices, dtype=float)
    if points.ndim != 2 or points.shape[0] != 3 or points.shape[1] < 2 or not np.isfinite(points).all():
        return None
    return points


def _ensure_wire_paths(coil_parts) -> None:
    """Leave every part with a finite path so later field steps can run."""
    import numpy as np
    from pyCoilGen.sub_functions.data_structures import Shape3D

    for part in coil_parts:
        if _track_vertices(getattr(part, "wire_path", None)) is not None:
            continue
        best = None
        pools = (
            list(getattr(part, "connected_group", None) or []),
            list(getattr(part, "contour_lines", None) or []),
        )
        for pool in pools:
            for track in pool:
                points = _track_vertices(track)
                if points is None:
                    continue
                if best is None or points.shape[1] > best[0].shape[1]:
                    best = (points, track)
            if best is not None:
                break
        if best is None:
            continue
        points, track = best
        surface = getattr(track, "uv", None)
        if surface is None:
            surface = np.zeros((2, points.shape[1]))
        part.wire_path = Shape3D(v=points, uv=np.asarray(surface, dtype=float))


def interconnect_among_groups(coil_parts, input_args, m_c_part=None):
    """Join groups, and keep a wire path when a cut point is missing.

    pyCoilGen 0.2.4 selects a diagonal cell once every candidate distance has
    been rejected, then indexes a missing point. Circular Z gradients hit that
    path. Stop the join instead of aborting the contour solution.
    """
    import logging

    import numpy as np
    from pyCoilGen.sub_functions.data_structures import Cuts, DataStructure, Shape3D
    from pyCoilGen.sub_functions.interconnect_among_groups import open_loop_with_3d_sphere
    from pyCoilGen.sub_functions.remove_points_from_loop import remove_points_from_loop

    log = logging.getLogger(__name__)
    try:
        additional_points_to_remove = 2
        for part in coil_parts:
            connected = part.connected_group
            all_cut_points = np.concatenate([group.return_path.uv for group in connected], axis=1)
            level_hierarchy = [len(part.level_positions[i]) for i in range(len(part.level_positions))]
            for level_ind in range(max(level_hierarchy), -1, -1):
                levels_to_process = [idx for idx, value in enumerate(level_hierarchy) if value == level_ind]
                for current_level in levels_to_process:
                    groups_to_connect = part.group_levels[current_level].tolist()
                    is_enclosing = [0] * len(groups_to_connect)
                    if part.level_positions[current_level]:
                        groups_to_connect.append(part.level_positions[current_level][-1])
                        is_enclosing.append(1)
                    group_len = len(groups_to_connect)
                    num_connections_to_do = group_len - 1
                    if num_connections_to_do <= 0:
                        continue
                    part.opening_cuts_among_groups = [Cuts() for _ in range(num_connections_to_do)]
                    for connect_ind in range(num_connections_to_do):
                        grouptracks = [connected[group] for group in groups_to_connect]
                        without_returns = [connected[group].copy() for group in groups_to_connect]
                        for group_ind in range(group_len):
                            without_returns[group_ind].uv, without_returns[group_ind].v = remove_points_from_loop(
                                grouptracks[group_ind], all_cut_points, additional_points_to_remove
                            )
                            without_returns[group_ind].unrolled_coords = np.array([
                                np.arctan2(without_returns[group_ind].v[1, :], without_returns[group_ind].v[0, :]),
                                without_returns[group_ind].v[2, :],
                            ])
                        min_group_dists = np.full((group_len, group_len), np.inf)
                        min_pos_group = DataStructure(
                            v=[[None for _ in range(group_len)] for _ in range(group_len)],
                            uv=[[None for _ in range(group_len)] for _ in range(group_len)],
                        )
                        filled = np.zeros((group_len, group_len), dtype=bool)
                        for ind1 in range(group_len):
                            for ind2 in range(group_len):
                                if ind2 == ind1:
                                    continue
                                group_a = without_returns[ind1]
                                group_b = without_returns[ind2]
                                if group_a.v.shape[1] == 0 or group_b.v.shape[1] == 0:
                                    continue
                                near_dist = np.empty(group_a.v.shape[1])
                                for point_ind in range(group_a.v.shape[1]):
                                    distances = np.sqrt(
                                        (group_b.v[0, :] - group_a.v[0, point_ind]) ** 2
                                        + (group_b.v[1, :] - group_a.v[1, point_ind]) ** 2
                                        + (group_b.v[2, :] - group_a.v[2, point_ind]) ** 2
                                    )
                                    near_dist[point_ind] = np.min(distances)
                                total_min_ind = int(np.argmin(near_dist))
                                total_min_dist = float(near_dist[total_min_ind])
                                min_pos_group.uv[ind1][ind2] = without_returns[ind1].uv[:, total_min_ind]
                                min_pos_group.v[ind1][ind2] = without_returns[ind1].v[:, total_min_ind]
                                # A zero separation is the group's own point. Keep the coordinate, but do not select it.
                                if total_min_dist > 0 and np.isfinite(total_min_dist):
                                    min_group_dists[ind1, ind2] = total_min_dist
                                    filled[ind1, ind2] = True
                        if not filled.any():
                            log.warning("Stopped joining coil groups: no separated cut points remain.")
                            break
                        couple_group2, couple_group1 = np.unravel_index(int(np.argmin(min_group_dists)), min_group_dists.shape)
                        couple_group1 = int(couple_group1)
                        couple_group2 = int(couple_group2)
                        target_point_p = min_pos_group.v[couple_group1][couple_group2]
                        other_point_p = min_pos_group.v[couple_group2][couple_group1]
                        if target_point_p is None or other_point_p is None:
                            log.warning("Stopped joining coil groups: a connection point is missing.")
                            break
                        target_point = [[target_point_p[0]], [target_point_p[1]], [target_point_p[2]]]
                        opened_group_1, cut_shape_1, _ = open_loop_with_3d_sphere(
                            grouptracks[couple_group1], target_point, input_args.interconnection_cut_width
                        )
                        target_point = [[other_point_p[0]], [other_point_p[1]], [other_point_p[2]]]
                        opened_group_2, cut_shape_2, _ = open_loop_with_3d_sphere(
                            grouptracks[couple_group2], target_point, input_args.interconnection_cut_width
                        )
                        part.opening_cuts_among_groups[connect_ind].cut1 = cut_shape_1
                        part.opening_cuts_among_groups[connect_ind].cut2 = cut_shape_2
                        track_one = np.concatenate([opened_group_1.v, opened_group_2.v], axis=1)
                        track_two = np.concatenate([opened_group_2.v, opened_group_1.v], axis=1)
                        length_one = np.sum(np.linalg.norm(track_one[:, 1:] - track_one[:, :-1], axis=0))
                        length_two = np.sum(np.linalg.norm(track_two[:, 1:] - track_two[:, :-1], axis=0))
                        if length_one < length_two:
                            fused_group = Shape3D(
                                v=track_one,
                                uv=np.concatenate([opened_group_1.uv, opened_group_2.uv], axis=1),
                            )
                        else:
                            fused_group = Shape3D(
                                v=track_two,
                                uv=np.concatenate([opened_group_2.uv, opened_group_1.uv], axis=1),
                            )
                        if is_enclosing[couple_group1]:
                            connected[groups_to_connect[couple_group1]].uv = fused_group.uv
                            connected[groups_to_connect[couple_group1]].v = fused_group.v
                            is_enclosing.pop(couple_group2)
                            groups_to_connect = np.delete(groups_to_connect, couple_group2)
                        else:
                            connected[groups_to_connect[couple_group2]].uv = fused_group.uv
                            connected[groups_to_connect[couple_group2]].v = fused_group.v
                            is_enclosing.pop(couple_group1)
                            groups_to_connect = np.delete(groups_to_connect, couple_group1)
                        group_len = len(groups_to_connect)
            lengths = [(len(group.v[0]), index) for index, group in enumerate(connected)]
            _, final_index = max(lengths)
            full_track = connected[final_index]
            min_ind = np.argmax(full_track.v[2, :])
            full_track.v = np.roll(full_track.v, -min_ind - 1, axis=1)
            full_track.uv = np.roll(full_track.uv, -min_ind - 1, axis=1)
            part.wire_path = full_track
    except Exception as exc:
        log.warning("pyCoilGen group interconnection stopped: %s", exc)
    _ensure_wire_paths(coil_parts)
    return coil_parts


def install():
    import numpy as np
    import pyCoilGen.pyCoilGen_release as release
    import pyCoilGen.sub_functions.interconnect_within_groups as within
    import pyCoilGen.sub_functions.interconnect_among_groups as among
    if getattr(within, '_adelpha_connections', False):
        return
    original = within.find_group_cut_position
    def cuts(group, center, mesh, b0, definition):
        if np.min(np.ptp(mesh.v, axis=0)) < 1e-10:
            return planar_group_cuts(group, center, mesh, b0, definition)
        return original(group, center, mesh, b0, definition)
    within.find_group_cut_position = cuts
    within.open_loop_with_3d_sphere = bounded_open_loop(within.open_loop_with_3d_sphere)
    among.open_loop_with_3d_sphere = bounded_open_loop(among.open_loop_with_3d_sphere)
    among.interconnect_among_groups = interconnect_among_groups
    release.interconnect_among_groups = interconnect_among_groups
    within._adelpha_connections = True
