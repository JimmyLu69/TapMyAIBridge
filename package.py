"""Build clean, deterministic archives. No working tree glob or user data."""
from pathlib import Path
from io import BytesIO
import gzip
import hashlib
import tarfile
import zipfile

root = Path(__file__).resolve().parent
output = root / "dist"
output.mkdir(exist_ok=True)
common = ["schedule.mjs", "diagnostics.mjs", "maintenance.mjs", "updater.mjs", "LICENSE", "README.md", "logo.svg", "bridge.mjs", "setup.mjs", "tasks.mjs", "local.mjs", "pairing.mjs", "downloads.mjs", "qrcode.mjs", "QR-LICENSE"]
extra = {
    "windows.zip": ["Install-Windows.cmd", "Windows-GUI.cmd", "Windows-GUI.ps1"],
    "macos.tar.gz": ["Install-macOS.command", "install.sh"],
    "linux.tar.gz": ["install.sh"],
}

def content(name):
    file = root / name
    if file.is_symlink() or not file.is_file():
        raise ValueError(name)
    data = file.read_bytes().replace(b"\r\n", b"\n")
    return data.replace(b"\n", b"\r\n") if name.endswith(".cmd") else data

sums = []
for target, files in extra.items():
    archive = output / ("TapMyAIBridge-" + target)
    entries = {"TapMyAIBridge/" + name: content(name) for name in common + files}
    if target.endswith(".zip"):
        with zipfile.ZipFile(archive, "w") as dest:
            for name, data in entries.items():
                info = zipfile.ZipInfo(name)
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                dest.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
        with zipfile.ZipFile(archive) as src:
            assert {n: src.read(n) for n in src.namelist()} == entries
    else:
        with gzip.GzipFile(archive, "wb", mtime=0) as stream, tarfile.open(fileobj=stream, mode="w") as dest:
            for name, data in entries.items():
                info = tarfile.TarInfo(name)
                info.mode = 0o755 if name.endswith((".command", ".sh")) else 0o644
                info.size = len(data)
                dest.addfile(info, BytesIO(data))
        with tarfile.open(archive) as src:
            assert {n: src.extractfile(n).read() for n in src.getnames()} == entries
    sums.append(hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + archive.name)
(output / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="ascii")
print("\n".join(sums))
