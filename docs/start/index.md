---
title: Getting started with Adelpha MRI
description: Install Adelpha MRI, launch the desktop app, configure a scanner model, and set up the developer toolchain for Tauri and the Python runtime.
icon: lucide/rocket
---

# Getting started

Adelpha is a desktop app. Most people only need the installer. Developers use the same UI with `make tauri-dev`.

## If you have the app

1. [Download](download.md) the installer for this computer, then install it.
2. Open it. On an unsigned Mac build, use **Right-click → Open** the first time. If macOS still blocks it, see [If macOS blocks the DMG](download.md#if-macos-blocks-the-dmg).
3. Wait for the intro and the Python runtime. The terminal live dot should turn green.
4. Open **Settings** and set these:

    | Page | What to set |
    | --- | --- |
    | **3D Model** | Bundled scanner, or import GLB. [Settings](../guide/settings.md). |
    | **AI & Agents** | Google AI key if you want Agents. |
    | **Digital Twin** | Simulated scanner, 48 mT Halbach, or a custom system. Scanner and environment apply without a full restart. |
    | **Devices** | Camera, and `devices.json` for a Pi or Arduino bridge. [Device link](../guide/devices.md). |

5. Switch workspace with the top-bar pill, or **⌘K** / **Ctrl+K**.

Config, MRI data, and `supervisor.log` live outside the app. An optional Agents key is `google_api_key` in the app config folder.

!!! warning "Black window after a bad CAD import"
    Quit Adelpha, then remove this app’s WebKit data and reopen:

    ```bash
    rm -rf ~/Library/WebKit/org.adelpha.digital-twin-ui
    ```

    Current builds also offer **Clear imported models**. This does not delete DTAM or console config.

## If you are developing

### Requirements

| Tool | Purpose |
| --- | --- |
| Node.js 22+ | Vite UI and Tauri CLI |
| Rust (stable) | Desktop shell |
| Python 3.10–3.12 | Supervisor and sidecar freeze |
| [uv](https://docs.astral.sh/uv/) | `make install` and the docs site |

DTAM is already in this repository at `sidecar/dtam/`. The public Python library is `sidecar/python/adelpha/` (`pip install adelpha`; `from adelpha import telemetry, feedback`). [Python package](../guide/python.md).

```bash
make install
make tauri-dev
```

That starts Vite, the Tauri window, and `python -m adelpha_runtime`. You do not need three extra terminals for Twin, Agents, and MRI unless you are working in the **browser only**.

### Passive shimming

Hardware → **Passive shimming** is an Adelpha service at `/api/shim`, not part of the imaging console. It runs [passive_shimming](https://github.com/imr-framework/passive_shimming/tree/dev_ws_2026) from `sidecar/shim/.venv`. That package needs NumPy 2. The venv is gitignored. The solver commit is pinned in `sidecar/shim/requirements.txt`. Gradient coils use `/api/coil` with `sidecar/coil/.venv`. RF coils use `/api/rf` with `sidecar/RFcoilbuilder/.venv`. The Magnet workspace designs Halbach arrays through `/api/magnet/halbach`. [FEM](../guide/fem.md) imports its own STEP file and uses `/api/magnet/fem`; it requires Python with Gmsh and Elmer installed.

```bash
uv venv sidecar/shim/.venv --python 3.10
uv pip install --python sidecar/shim/.venv/bin/python -r sidecar/shim/requirements.txt
```

Restart Adelpha after the install. The desk loads a measured field map (`.npy`, x, y, z in mm and B in mT) and shows it before shimming; `sidecar/console/notebooks/passive_shimming/data/Exp_1044_2026831.npy` is one to start with. After a run, **Export trays & report** writes the top and bottom STLs, Magpylib collections, and run report to a folder you choose. Details are in `sidecar/shim/README.md`.

### Browser-only (`npm run dev`)

Vite on port **5173** proxies Twin, Agents, MRI, magnet, and coil. Vite starts Twin, magnet, and coil when those ports are free. Start Agents and MRI yourself:

| Service | Command | URL | Needed for |
| --- | --- | --- | --- |
| Twin API | from `sidecar/dtam/`: `make twin-api` | `http://127.0.0.1:8080` | Digital Twin telemetry |
| Agents API | from `sidecar/dtam/`: `make agents-api` | `http://127.0.0.1:8001` | Agents chat |
| MRI API | from `sidecar/console/`: `python -m services.api` | `http://127.0.0.1:8002` | Imaging Console |
| Magnet / FEM | started by Vite on `:8005` | `http://127.0.0.1:8005` | Halbach design and FEM |
| Gradient coils | started by Vite on `:8006` | `http://127.0.0.1:8006` | Gradient coil design |

```bash
cd sidecar/dtam && make agents-api    # needs GOOGLE_API_KEY in sidecar/dtam/.env or the shell
cd sidecar/console && python -m services.api
```

Browser Vite does not proxy `/api/rf` or `/api/shim`. Use `make tauri-dev` for RF coils and passive shimming.

The in-app terminal has **no real shell** in the browser. Use `make tauri-dev` for that.

Health checks:

```bash
curl -s http://127.0.0.1:8080/health
curl -s http://127.0.0.1:8002/health
```

!!! note "API key"
    Prefer `GOOGLE_API_KEY` in `sidecar/dtam/.env` or **Settings → AI & Agents** in the desktop app. Nested agent `.env` files are easy to miss.

### What “good” looks like

| Check | Expect |
| --- | --- |
| Terminal live dot | Green · connected |
| System Context | `scanner_id / mode` from the twin |
| Telemetry | Thermal / \(B_0\) / EMI / RF updating about every 1.5 s |
| Agents | Online after a key is saved (desktop) or `make agents-api` (browser) |
| Imaging Console | Registration and queue after the MRI API is up |

## Docs site

```bash
uv sync --group docs
make docs-serve
```

See [Docs site](../project/docs-site.md).

## Installers

```bash
make sidecar
make dist-current
```

That builds a current-OS installer (DMG / NSIS / deb or AppImage). Recipients of a **packaged** Adelpha do not start Twin or MRI APIs themselves.

Unsigned Mac builds: **Right-click → Open**, or see [Signing](../packaging/signing.md).

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| Recovery screen | Export diagnostics; read `<app-log>/supervisor.log` |
| Agents offline | Save a Google API key in Settings, or start `make agents-api` in browser mode |
| Imaging Console empty | Console service must be healthy; in Vite mode start `python -m services.api` |
| Exam disappeared | Expected after an API restart. Register again. |
| Camera blocked (Mac) | System Settings → Camera, or `tccutil reset Camera org.adelpha.digital-twin-ui` |
| Device listener not configured | Put `devices.json` in **Settings → Devices → Open config folder**, then Restart. [Device link](../guide/devices.md). |
| Hardware dashboard empty | Twin must not be in simulation; `scanner_id` must match; the device row should read **Connected**. Partial boards still show Notes for missing families. [Device link](../guide/devices.md). |
| CAD import missing in an old DMG | Rebuild the installer; older packages blocked WASM and `blob:` URLs |
| Terminal has no shell | Use the desktop app, not `npm run dev` |
| Gatekeeper warning | Unsigned local build. **Right-click → Open**, or `xattr -cr` as in [If macOS blocks the DMG](download.md#if-macos-blocks-the-dmg). |
