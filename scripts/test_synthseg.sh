#!/usr/bin/env bash
# Run from any directory. Does not install dependencies or modify subject data.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -n "${ADELPHA_DEV_PYTHON:-}" ]]; then
    python="$ADELPHA_DEV_PYTHON"
elif [[ -x sidecar/dtam/.venv/bin/python ]]; then
    python="$PWD/sidecar/dtam/.venv/bin/python"
else
    python="$PWD/runtime/python/.venv/bin/python"
fi
if [[ ! -x "$python" ]]; then
    echo "Adelpha Python runtime missing. Run make install-python-runtime." >&2
    exit 1
fi
echo "Testing runtime: $python"
"$python" -m pytest -q -rs tests/test_adelpha_synthseg.py
npm test -- --run src/twin/studio/SynthSeg.test.tsx \
    src/twin/studio/DatasetLifecycle.test.tsx \
    src/twin/studio/DatasetStudio.test.tsx \
    src/twin/studio/datasetVolume.test.ts \
    src/twin/studio/StudioApplication.test.tsx
npx tsc --noEmit
cargo test --manifest-path src-tauri/Cargo.toml synthseg_
if [[ "${ADELPHA_TEST_REAL_PREFLIGHT:-0}" == "1" ]]; then
    (cd runtime/python && "$python" -m adelpha_runtime segment-anatomy --check)
fi
