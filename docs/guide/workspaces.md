---
title: Adelpha MRI workspaces
description: Switch among Digital Twin, Imaging Console, and Engineering Studio in Adelpha MRI without quitting the desktop app.
icon: lucide/layout-grid
---

# Workspaces

Adelpha is three rooms in one window. Switch without quitting.

## Top bar

```text
Adelpha  ·  health  ·  scanner / mode  ·  workspace  ·  Settings  ·  Menu
```

| Control | Role |
| --- | --- |
| **Health** | Twin, Console, and Agents at a glance |
| **System Context** | `scanner_id / mode`, plus twin version in the dropdown |
| **Workspace** | **Digital Twin**, **Imaging Console**, or **Engineering Studio** |
| **Settings** | Models, twin runtime, Agents key, devices, updates. [Settings](settings.md). |
| **Menu** | Changes with the workspace (especially Imaging Console) |

## How to switch

| Method | Action |
| --- | --- |
| Workspace pill | Click the current name → pick another |
| Keyboard | **⌘K** / **Ctrl+K** (ignored while you type in a field) |
| Escape | Closes open menus |

The last workspace is remembered. **Settings → Workspace** decides launch:

| Setting | Effect |
| --- | --- |
| **Restore layout on launch** on | Reopen the last workspace and side-panel state |
| **Restore layout on launch** off | Open **Startup workspace** |
| **Remember side panel width** | Keep the telemetry column width (Digital Twin) |

## Digital Twin

The default room:

| Area | Contents |
| --- | --- |
| **3D viewport** | Tool rail: magnet, EMI, RF, camera, gradient |
| **Side panel** | Telemetry, Agents, forecast, notes, sensors, CAD view |
| **Live dashboard** | Temperature and noise charts |
| **Bottom console** | Logging and a real shell (desktop only) |

See [Dashboard](dashboard.md).

## Imaging Console

Full-width operator layout: register a patient, build a queue, open studies, ping the scanner. Appearance follows the selected [theme](settings.md#appearance).

See [Imaging Console](imaging-console.md).

## Engineering Studio

Project workspaces for assembly design, hardware studies, and acquisition. The home page lists **Projects**, **Examples**, and **Tutorials**.

**New project** offers **Hardware** or **Acquisition**. Hardware then opens Assembly, Halbach array, FEM, Gradient coils, RF coils, or Passive shimming.

| Workspace | What it does |
| --- | --- |
| **Assembly** | Viewport shows parts marked **Add to simulation**. Orbit, pan, inspect, Front / Right / Top / Iso, view cube, fit (**F**). |
| **Halbach array** | **Generate array**, then export **Slice STL**, **Assembly STL**, **Slice STEP**, or **Assembly STEP**. **Run study** is reserved; this workspace does not solve the field. |
| **FEM** | Import a STEP file. See [FEM simulation](fem.md). |
| **Gradient coils** | Cylinder, planar, biplanar, or circular formers. After a completed continuous winding, **Export STL** and **Export STEP** appear. |
| **RF coils** | Solenoid design. **Save STL** after a completed run. |
| **Passive shimming** | Load a `.npy` field map, or run the synthetic bore field. **Export trays & report** after a run. |

**Tutorials** open a short lesson, then an action such as **Open 3D Model**, **Open Examples**, **Open Components**, or **Go to Projects**.

Acquisition is an MRZero Bloch simulator. The default empty state is **A Bloch simulator**. **Use parameters** opens [Imaging Console](imaging-console.md) with that sequence and its imaging fields in the queue. **Custom dataset** loads one 3D `.nii` or `.nii.gz` image, or a subject folder. **Use parameters** is available on the default phantom path.

[FEM simulation](fem.md) uses a collapsible project drawer, CAD / Mesh / Results views, and a right-hand inspector. The study name stays at the bottom of the drawer.

Projects save automatically on this computer. **Close project** returns to the project list without deleting work. Reopen a project to continue with its latest saved setup and result. **Delete project** explicitly removes the saved project and local history.
