"""Convert VieNeu-TTS Ogg Opus story audio files to MP3 64k mono and update manifest.json.

Reuses the WindowsApps-safe ffmpeg/ffprobe staging pattern and atomic file
replacement conventions from render_pack.py so manifest.json remains 100%
compatible with render_pack.py resume checks.
"""

from __future__ import annotations

import argparse
import atexit
import contextvars
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_AUDIO_DIR = Path(__file__).resolve().parent / "audio"
DEFAULT_BITRATE = "64k"
TARGET_SAMPLE_RATE = 48000
TARGET_CHANNELS = 1
TARGET_FORMAT = "mp3"

STORY_ID_RE = re.compile(r"w(\d+)-d([1-7])")
SAFE_SOURCE_FILE_RE = re.compile(r"[A-Za-z0-9_-]+\.(opus|mp3)")
BITRATE_RE = re.compile(r"[1-9]\d*[kKmM]?")

_STAGED_TOOL_DIRS: set[Path] = set()


class CLIError(Exception):
    """Raised for invalid CLI arguments."""


class SetupError(Exception):
    """Raised for missing tools, invalid manifest, or unrecoverable errors."""


@dataclass(frozen=True)
class ConvertConfig:
    audio_dir: Path
    bitrate: str
    dry_run: bool
    delete_opus: bool


def _configure_stdio_utf8() -> None:
    """Prevent Windows cp1252 console encoding errors on Vietnamese text."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


def _resolve_user_path(raw: str) -> Path:
    """Resolve a user-supplied path relative to the caller's working directory."""
    return (Path.cwd() / Path(raw).expanduser()).resolve()


def parse_args(argv: list[str]) -> ConvertConfig:
    """Parse and validate CLI arguments."""
    parser = argparse.ArgumentParser(
        prog="convert_opus_to_mp3.py",
        description=(
            "Convert static Thai Giao .opus story files to 64k mono 48 kHz .mp3 "
            "and update manifest.json atomically."
        ),
    )
    parser.add_argument(
        "--audio-dir",
        default=None,
        help="Directory containing .opus files and manifest.json (default: tools/vieneu-server/audio)",
    )
    parser.add_argument(
        "--bitrate",
        default=DEFAULT_BITRATE,
        help=f"MP3 target audio bitrate (default: {DEFAULT_BITRATE})",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview planned conversions without encoding or modifying manifest.json",
    )
    parser.add_argument(
        "--delete-opus",
        action="store_true",
        help="Delete source .opus files after verified MP3 conversion and manifest update",
    )

    try:
        ns = parser.parse_args(argv)
    except SystemExit as exc:
        if exc.code == 0:
            raise
        raise CLIError(f"Invalid command-line arguments (exit {exc.code})") from exc

    if ns.audio_dir is None:
        audio_dir = DEFAULT_AUDIO_DIR.resolve()
    else:
        if not isinstance(ns.audio_dir, str) or not ns.audio_dir.strip():
            raise CLIError("Invalid --audio-dir: path must be non-empty")
        audio_dir = _resolve_user_path(ns.audio_dir)

    bitrate = ns.bitrate.strip() if isinstance(ns.bitrate, str) else ""
    if not BITRATE_RE.fullmatch(bitrate):
        raise CLIError(
            f"Invalid --bitrate {ns.bitrate!r}: expected positive number with optional k/M suffix (e.g. 64k)"
        )

    return ConvertConfig(
        audio_dir=audio_dir,
        bitrate=bitrate,
        dry_run=bool(ns.dry_run),
        delete_opus=bool(ns.delete_opus),
    )


def _safe_unlink(path: Path | None) -> None:
    if path is None:
        return
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def _cleanup_staged_dir(path: Path) -> None:
    """Remove a temporary staging directory and unregister it from atexit tracking."""
    _STAGED_TOOL_DIRS.discard(path)
    if not path.exists():
        return
    try:
        for child in path.rglob("*"):
            try:
                if child.is_file():
                    os.chmod(child, 0o600)
            except OSError:
                pass
    except OSError:
        pass
    shutil.rmtree(path, ignore_errors=True)


def _cleanup_all_staged_dirs() -> None:
    """Remove any remaining staged executable directories on process exit."""
    for path in list(_STAGED_TOOL_DIRS):
        _cleanup_staged_dir(path)


atexit.register(_cleanup_all_staged_dirs)


class _ExecutableStagingScope:
    """Tracks the temporary staging directory for WindowsApps executables within a run."""

    def __init__(self) -> None:
        self._dir: Path | None = None

    def get_or_create_dir(self, tool_name: str, src_path: Path, hint: str) -> Path:
        if self._dir is None:
            temp_root = tempfile.gettempdir()
            try:
                created = Path(tempfile.mkdtemp(prefix="ivf-staged-tools-"))
            except OSError as exc:
                raise SetupError(
                    f"Failed to create temporary staging directory for {tool_name!r} "
                    f"(source: {src_path}, destination: {temp_root}): {exc}. {hint}"
                ) from exc
            self._dir = created
            _STAGED_TOOL_DIRS.add(created)
        return self._dir

    def cleanup(self) -> None:
        if self._dir is not None:
            _cleanup_staged_dir(self._dir)
            self._dir = None


_ACTIVE_STAGING_SCOPE: contextvars.ContextVar[_ExecutableStagingScope | None] = contextvars.ContextVar(
    "_ACTIVE_STAGING_SCOPE",
    default=None,
)


def _has_windowsapps_parent(path_obj: Path | PureWindowsPath) -> bool:
    return any(part.lower() == "windowsapps" for part in path_obj.parent.parts)


def _is_windowsapps_path(executable_path: str) -> bool:
    """Return True on Windows when executable_path resides inside a WindowsApps directory."""
    if sys.platform != "win32":
        return False
    raw_path = Path(executable_path)
    if _has_windowsapps_parent(raw_path) or _has_windowsapps_parent(PureWindowsPath(executable_path)):
        return True
    try:
        resolved_path = raw_path.resolve()
    except OSError:
        return False
    return _has_windowsapps_parent(resolved_path) or _has_windowsapps_parent(PureWindowsPath(str(resolved_path)))


def _probe_args_for_executable(name: str) -> list[str]:
    if name.lower() in ("ffmpeg", "ffprobe"):
        return ["-version"]
    return ["--version"]


def _stage_windowsapps_executable(name: str, resolved_path: str, hint: str) -> str:
    """Copy a WindowsApps-packaged executable into a writable temp dir and verify launch."""
    src_path = Path(resolved_path)
    scope = _ACTIVE_STAGING_SCOPE.get()
    owned_standalone_dir: Path | None = None

    if scope is not None:
        base_dir = scope.get_or_create_dir(name, src_path, hint)
    else:
        temp_root = tempfile.gettempdir()
        try:
            owned_standalone_dir = Path(tempfile.mkdtemp(prefix="ivf-staged-tools-"))
        except OSError as exc:
            raise SetupError(
                f"Failed to create temporary staging directory for {name!r} "
                f"(source: {src_path}, destination: {temp_root}): {exc}. {hint}"
            ) from exc
        _STAGED_TOOL_DIRS.add(owned_standalone_dir)
        base_dir = owned_standalone_dir

    dest_name = src_path.name or f"{name}.exe"
    dest_path = base_dir / dest_name
    if dest_path.exists():
        safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("_") or "tool"
        try:
            sub_dir = Path(tempfile.mkdtemp(dir=str(base_dir), prefix=f"{safe_name}-"))
        except OSError as exc:
            if owned_standalone_dir is not None:
                _cleanup_staged_dir(owned_standalone_dir)
            raise SetupError(
                f"Failed to create staging subdirectory for {name!r} "
                f"(source: {src_path}, destination: {base_dir}): {exc}. {hint}"
            ) from exc
        dest_path = sub_dir / dest_name

    try:
        try:
            shutil.copyfile(str(src_path), str(dest_path))
        except OSError as exc:
            _safe_unlink(dest_path)
            raise SetupError(
                f"Failed to copy executable {name!r} from WindowsApps source {src_path} "
                f"to {dest_path}: {exc}. {hint}"
            ) from exc

        probe_cmd = [str(dest_path), *_probe_args_for_executable(name)]
        try:
            proc = subprocess.run(
                probe_cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                timeout=15,
            )
        except OSError as exc:
            _safe_unlink(dest_path)
            raise SetupError(
                f"Failed to launch staged executable {name!r} "
                f"(source: {src_path}, destination: {dest_path}): {exc}. {hint}"
            ) from exc
        except subprocess.TimeoutExpired as exc:
            _safe_unlink(dest_path)
            raise SetupError(
                f"Timed out launching staged executable {name!r} "
                f"(source: {src_path}, destination: {dest_path}): {exc}. {hint}"
            ) from exc

        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or "").strip()
            _safe_unlink(dest_path)
            raise SetupError(
                f"Staged executable {name!r} failed launch verification (exit {proc.returncode}; "
                f"source: {src_path}, destination: {dest_path}): {err or 'no error output'}. {hint}"
            )
    except BaseException:
        if owned_standalone_dir is not None:
            _cleanup_staged_dir(owned_standalone_dir)
        raise

    return str(dest_path)


def require_executable(name: str, hint: str) -> str:
    """Locate an executable on PATH or stage from WindowsApps."""
    resolved = shutil.which(name)
    if not resolved:
        raise SetupError(f"Required executable {name!r} was not found on PATH. {hint}")
    if _is_windowsapps_path(resolved):
        return _stage_windowsapps_executable(name, resolved, hint)
    return resolved


def story_sort_key(story_id: str) -> tuple[int, int, str]:
    """Deterministic numeric sort key (week, day, id)."""
    match = STORY_ID_RE.fullmatch(story_id)
    if match:
        return (int(match.group(1)), int(match.group(2)), story_id)
    return (sys.maxsize, sys.maxsize, story_id)


def resolve_inside_dir(audio_dir: Path, filename: str) -> Path:
    """Resolve a validated single-segment filename strictly inside audio_dir."""
    if not isinstance(filename, str) or not SAFE_SOURCE_FILE_RE.fullmatch(filename):
        raise SetupError(f"Unsafe manifest filename {filename!r}")
    base_resolved = audio_dir.resolve()
    candidate = audio_dir / filename
    if candidate.is_symlink():
        raise SetupError(f"Refusing symlink audio path: {candidate}")
    resolved = candidate.resolve()
    if resolved.parent != base_resolved:
        raise SetupError(f"Audio path escaped audio_dir: {filename!r}")
    return resolved


def load_and_validate_manifest(manifest_path: Path, audio_dir: Path) -> list[dict[str, Any]]:
    """Load manifest.json as a JSON array and validate id and single-segment file fields."""
    if not manifest_path.is_file():
        raise SetupError(f"Manifest file not found: {manifest_path}")
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SetupError(f"Failed to parse manifest {manifest_path}: {exc}") from exc

    if not isinstance(raw, list):
        raise SetupError(f"Manifest {manifest_path} must be a top-level JSON array")

    seen_ids: set[str] = set()
    validated: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise SetupError(f"Manifest entry[{idx}] must be a JSON object")
        story_id = entry.get("id")
        if not isinstance(story_id, str) or not STORY_ID_RE.fullmatch(story_id):
            raise SetupError(f"Manifest entry[{idx}] has invalid id {story_id!r} (expected ^w\\d+-d[1-7]$)")
        if story_id in seen_ids:
            raise SetupError(f"Duplicate id in manifest: {story_id!r}")
        seen_ids.add(story_id)

        file_name = entry.get("file")
        if not isinstance(file_name, str) or not SAFE_SOURCE_FILE_RE.fullmatch(file_name):
            raise SetupError(
                f"Manifest entry {story_id!r} has invalid file {file_name!r} "
                "(expected single-segment ^[A-Za-z0-9_-]+\\.(opus|mp3)$)"
            )
        resolve_inside_dir(audio_dir, file_name)
        validated.append(dict(entry))

    validated.sort(key=lambda item: story_sort_key(str(item["id"])))
    return validated


def write_json_atomically(path: Path, payload: Any) -> None:
    """Write UTF-8 JSON atomically to path."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    os.close(fd)
    try:
        serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        with open(tmp_name, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(serialized)
            handle.flush()
            try:
                os.fsync(handle.fileno())
            except OSError:
                pass
        os.replace(tmp_name, path)
    except BaseException:
        try:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
        except OSError:
            pass
        raise


def encode_opus_to_mp3_part(
    ffmpeg_bin: str,
    opus_path: Path,
    part_path: Path,
    bitrate: str,
) -> None:
    """Transcode a local .opus file to an MP3 .part file via ffmpeg."""
    cmd = [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(opus_path),
        "-vn",
        "-c:a",
        "libmp3lame",
        "-b:a",
        bitrate,
        "-ac",
        str(TARGET_CHANNELS),
        "-ar",
        str(TARGET_SAMPLE_RATE),
        "-f",
        TARGET_FORMAT,
        str(part_path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(f"ffmpeg encode failed (exit {proc.returncode}): {err or 'no error output'}")


def probe_and_verify_mp3(ffprobe_bin: str, mp3_path: Path) -> tuple[float, int]:
    """Verify MP3 output via ffprobe (codec mp3, 48000 Hz, mono, positive duration)."""
    if not mp3_path.is_file():
        raise RuntimeError(f"Encoded file does not exist: {mp3_path}")
    file_bytes = mp3_path.stat().st_size
    if file_bytes <= 0:
        raise RuntimeError(f"Encoded file is empty: {mp3_path}")

    cmd = [
        ffprobe_bin,
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=codec_name,sample_rate,channels,duration:format=duration,size",
        "-of",
        "json",
        str(mp3_path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(f"ffprobe failed (exit {proc.returncode}): {err or 'no error output'}")

    try:
        info = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"ffprobe returned invalid JSON: {exc}") from exc

    streams = info.get("streams")
    if not isinstance(streams, list) or not streams or not isinstance(streams[0], dict):
        raise RuntimeError("ffprobe found no valid audio stream in encoded file")
    stream = streams[0]

    codec_name = str(stream.get("codec_name") or "").lower()
    if codec_name != "mp3":
        raise RuntimeError(f"ffprobe codec mismatch: expected 'mp3', got {codec_name!r}")

    try:
        sample_rate = int(stream.get("sample_rate"))
    except (TypeError, ValueError) as exc:
        raise RuntimeError(f"ffprobe invalid sample_rate: {stream.get('sample_rate')!r}") from exc
    if sample_rate != TARGET_SAMPLE_RATE:
        raise RuntimeError(
            f"ffprobe sample_rate mismatch: expected {TARGET_SAMPLE_RATE}, got {sample_rate}"
        )

    try:
        channels = int(stream.get("channels"))
    except (TypeError, ValueError) as exc:
        raise RuntimeError(f"ffprobe invalid channels: {stream.get('channels')!r}") from exc
    if channels != TARGET_CHANNELS:
        raise RuntimeError(f"ffprobe channels mismatch: expected {TARGET_CHANNELS}, got {channels}")

    fmt_obj = info.get("format") if isinstance(info.get("format"), dict) else {}
    raw_duration = fmt_obj.get("duration")
    if raw_duration in (None, "", "N/A"):
        raw_duration = stream.get("duration")
    try:
        duration_s = float(raw_duration)
    except (TypeError, ValueError) as exc:
        raise RuntimeError(f"ffprobe missing/invalid duration: {raw_duration!r}") from exc
    if not math.isfinite(duration_s) or duration_s <= 0.0:
        raise RuntimeError(f"ffprobe non-positive duration: {duration_s!r}")

    return duration_s, file_bytes


def build_updated_entry(
    existing: dict[str, Any],
    *,
    mp3_filename: str,
    actual_bytes: int,
    duration_s: float,
    bitrate: str,
) -> dict[str, Any]:
    """Build manifest entry preserving render_pack.py resume keys and canonical schema."""
    updated: dict[str, Any] = {
        "id": existing["id"],
        "file": mp3_filename,
        "bytes": actual_bytes,
        "duration_s": round(duration_s, 3),
    }
    for key in ("words", "voice", "model", "precision"):
        if key in existing:
            updated[key] = existing[key]
    updated["format"] = TARGET_FORMAT
    updated["bitrate"] = bitrate
    if "text_hash" in existing:
        updated["text_hash"] = existing["text_hash"]
    return updated


def is_already_converted_mp3(
    entry: dict[str, Any],
    *,
    audio_dir: Path,
    bitrate: str,
) -> tuple[bool, int]:
    """Check if entry is already an up-to-date MP3 matching target bitrate and on-disk size."""
    story_id = entry["id"]
    expected_file = f"{story_id}.mp3"
    if entry.get("file") != expected_file:
        return (False, 0)
    if entry.get("format") != TARGET_FORMAT:
        return (False, 0)
    if entry.get("bitrate") != bitrate:
        return (False, 0)
    recorded_bytes = entry.get("bytes")
    if not isinstance(recorded_bytes, int) or isinstance(recorded_bytes, bool) or recorded_bytes <= 0:
        return (False, 0)
    recorded_duration = entry.get("duration_s")
    if (
        not isinstance(recorded_duration, (int, float))
        or isinstance(recorded_duration, bool)
        or not math.isfinite(float(recorded_duration))
        or float(recorded_duration) <= 0.0
    ):
        return (False, 0)
    mp3_path = resolve_inside_dir(audio_dir, expected_file)
    if not mp3_path.is_file():
        return (False, 0)
    actual_bytes = mp3_path.stat().st_size
    if actual_bytes <= 0 or actual_bytes != recorded_bytes:
        return (False, 0)
    return (True, actual_bytes)


def flush_manifest(manifest_path: Path, entries_by_id: dict[str, dict[str, Any]]) -> None:
    """Sort manifest entries by (week, day) and atomically write manifest.json."""
    ordered = sorted(entries_by_id.values(), key=lambda e: story_sort_key(str(e["id"])))
    write_json_atomically(manifest_path, ordered)


def run(argv: list[str]) -> int:
    """Main entrypoint returning process exit code."""
    _configure_stdio_utf8()

    try:
        config = parse_args(argv)
    except CLIError as exc:
        print(f"CLI error: {exc}", file=sys.stderr, flush=True)
        return 2

    staging_scope = _ExecutableStagingScope()
    scope_token = _ACTIVE_STAGING_SCOPE.set(staging_scope)
    active_part_path: Path | None = None

    try:
        try:
            if not config.audio_dir.is_dir():
                raise SetupError(f"Audio directory not found: {config.audio_dir}")
            manifest_path = config.audio_dir / "manifest.json"
            entries = load_and_validate_manifest(manifest_path, config.audio_dir)
            if not entries:
                raise SetupError(f"Manifest {manifest_path} contains no entries")

            entries_by_id = {entry["id"]: entry for entry in entries}
            needs_encode = any(
                not is_already_converted_mp3(entry, audio_dir=config.audio_dir, bitrate=config.bitrate)[0]
                for entry in entries
            )

            ffmpeg_bin: str | None = None
            ffprobe_bin: str | None = None
            if needs_encode and not config.dry_run:
                ffmpeg_bin = require_executable("ffmpeg", "Install FFmpeg and ensure 'ffmpeg' is on PATH.")
                ffprobe_bin = require_executable(
                    "ffprobe",
                    "Install FFmpeg (including ffprobe) and ensure it is on PATH.",
                )
        except SetupError as exc:
            print(f"Setup error: {exc}", file=sys.stderr, flush=True)
            return 1

        converted = 0
        skipped = 0
        failed = 0
        total = len(entries)

        for idx, entry in enumerate(entries):
            story_id = entry["id"]
            already_done, existing_bytes = is_already_converted_mp3(
                entry,
                audio_dir=config.audio_dir,
                bitrate=config.bitrate,
            )
            opus_filename = f"{story_id}.opus"
            mp3_filename = f"{story_id}.mp3"
            opus_path = resolve_inside_dir(config.audio_dir, opus_filename)
            mp3_path = resolve_inside_dir(config.audio_dir, mp3_filename)

            if already_done:
                skipped += 1
                print(
                    f"[{idx + 1}/{total}] status=skip id={story_id} file={mp3_filename} "
                    f"bytes={existing_bytes} bitrate={config.bitrate}",
                    flush=True,
                )
                if config.delete_opus and not config.dry_run and opus_path.is_file():
                    _safe_unlink(opus_path)
                continue

            if not opus_path.is_file():
                failed += 1
                print(
                    f"[{idx + 1}/{total}] status=failed id={story_id} error=missing source {opus_filename}",
                    file=sys.stderr,
                    flush=True,
                )
                continue

            if config.dry_run:
                converted += 1
                print(
                    f"[{idx + 1}/{total}] status=dry-run id={story_id} "
                    f"src={opus_filename} dst={mp3_filename} bitrate={config.bitrate} "
                    f"delete_opus={config.delete_opus}",
                    flush=True,
                )
                continue

            part_path = config.audio_dir / f"{story_id}.mp3.part"
            active_part_path = part_path
            try:
                _safe_unlink(part_path)
                if ffmpeg_bin is None or ffprobe_bin is None:
                    raise SetupError("ffmpeg/ffprobe were not initialized")
                encode_opus_to_mp3_part(
                    ffmpeg_bin=ffmpeg_bin,
                    opus_path=opus_path,
                    part_path=part_path,
                    bitrate=config.bitrate,
                )
                duration_s, _part_bytes = probe_and_verify_mp3(ffprobe_bin, part_path)
                os.replace(part_path, mp3_path)
                active_part_path = None
                actual_bytes = mp3_path.stat().st_size
                if actual_bytes <= 0:
                    raise RuntimeError(f"Final MP3 file is empty after rename: {mp3_path}")

                updated_entry = build_updated_entry(
                    entry,
                    mp3_filename=mp3_filename,
                    actual_bytes=actual_bytes,
                    duration_s=duration_s,
                    bitrate=config.bitrate,
                )
                entries_by_id[story_id] = updated_entry
                flush_manifest(manifest_path, entries_by_id)

                if config.delete_opus and opus_path != mp3_path:
                    _safe_unlink(opus_path)

                converted += 1
                print(
                    f"[{idx + 1}/{total}] status=converted id={story_id} file={mp3_filename} "
                    f"duration={updated_entry['duration_s']:.3f}s bytes={actual_bytes} bitrate={config.bitrate}",
                    flush=True,
                )
            except SetupError as exc:
                print(f"Setup error: {exc}", file=sys.stderr, flush=True)
                return 1
            except Exception as exc:
                failed += 1
                err_msg = str(exc).replace("\r", " ").replace("\n", " ").strip() or exc.__class__.__name__
                print(
                    f"[{idx + 1}/{total}] status=failed id={story_id} error={err_msg}",
                    file=sys.stderr,
                    flush=True,
                )
            finally:
                _safe_unlink(part_path)
                if active_part_path == part_path:
                    active_part_path = None

        print(
            f"Summary: total={total} converted={converted} skipped={skipped} failed={failed} dry_run={config.dry_run}",
            flush=True,
        )
        return 0 if failed == 0 else 1
    except KeyboardInterrupt:
        _safe_unlink(active_part_path)
        print("Interrupted by user (Ctrl-C).", file=sys.stderr, flush=True)
        return 130
    finally:
        _safe_unlink(active_part_path)
        _ACTIVE_STAGING_SCOPE.reset(scope_token)
        staging_scope.cleanup()


def main() -> int:
    try:
        return run(sys.argv[1:])
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 0


if __name__ == "__main__":
    sys.exit(main())
