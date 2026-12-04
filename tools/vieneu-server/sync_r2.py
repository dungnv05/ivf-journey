"""Upload static Thai Giao MP3 files and manifest.json to Cloudflare R2 (S3 API).

Safety guarantees:
- Secrets are NEVER accepted via CLI flags and NEVER logged or printed.
- Live upload requires explicit --confirm-upload (or --dry-run for local preview).
- --dry-run works purely from local audio_dir + manifest.json without boto3 or env file.
- MP3 files are uploaded first (immutable cache); manifest.json is uploaded last (max-age=60).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Iterable

DEFAULT_AUDIO_DIR = Path(__file__).resolve().parent / "audio"
DEFAULT_PREFIX = "thai-giao"
DEFAULT_ENV_FILE = "~/.config/ivf-r2.env"

STORY_ID_RE = re.compile(r"w(\d+)-d([1-7])")
SAFE_MP3_FILE_RE = re.compile(r"[A-Za-z0-9_-]+\.mp3")
PREFIX_RE = re.compile(r"[A-Za-z0-9/_-]+")
PREFIX_SEGMENT_RE = re.compile(r"[A-Za-z0-9_-]+")
R2_ENDPOINT_HOST_RE = re.compile(r"[A-Za-z0-9_-]+\.r2\.cloudflarestorage\.com", re.IGNORECASE)

MP3_CONTENT_TYPE = "audio/mpeg"
MP3_CACHE_CONTROL = "public, max-age=31536000, immutable"
MANIFEST_CONTENT_TYPE = "application/json; charset=utf-8"
MANIFEST_CACHE_CONTROL = "public, max-age=60"

REQUIRED_ENV_KEYS = (
    "R2_ACCOUNT_ID",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET",
    "R2_PUBLIC_BASE",
)


class CLIError(Exception):
    """Raised for invalid CLI arguments."""


class SetupError(Exception):
    """Raised for missing/invalid local files, env config, or upload setup."""


@dataclass(frozen=True)
class SyncConfig:
    audio_dir: Path
    prefix: str
    env_file: Path
    dry_run: bool
    confirm_upload: bool
    force: bool


@dataclass(frozen=True)
class PlannedUpload:
    key: str
    local_path: Path
    size_bytes: int
    content_type: str
    cache_control: str
    kind: str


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


def validate_prefix(raw_prefix: str) -> str:
    """Strictly validate R2 key prefix (no '..', '\\', leading/trailing '/', or empty/dot segments)."""
    if not isinstance(raw_prefix, str) or not raw_prefix:
        raise CLIError("Invalid --prefix: must be a non-empty string")
    if "\\" in raw_prefix or ".." in raw_prefix:
        raise CLIError(f"Invalid --prefix {raw_prefix!r}: '..' and '\\\\' are forbidden")
    if raw_prefix.startswith("/") or raw_prefix.endswith("/"):
        raise CLIError(f"Invalid --prefix {raw_prefix!r}: leading or trailing '/' is forbidden")
    if not PREFIX_RE.fullmatch(raw_prefix):
        raise CLIError(
            f"Invalid --prefix {raw_prefix!r}: only [A-Za-z0-9/_-] characters are allowed"
        )
    segments = raw_prefix.split("/")
    for seg in segments:
        if not seg or seg in (".", "..") or not PREFIX_SEGMENT_RE.fullmatch(seg):
            raise CLIError(f"Invalid --prefix {raw_prefix!r}: contains empty or invalid path segment")
    return raw_prefix


def parse_args(argv: list[str]) -> SyncConfig:
    """Parse and validate CLI arguments without accepting any secret values."""
    parser = argparse.ArgumentParser(
        prog="sync_r2.py",
        description=(
            "Preview (--dry-run) or upload (--confirm-upload) Thai Giao MP3 audio files "
            "and manifest.json to Cloudflare R2."
        ),
    )
    parser.add_argument(
        "--audio-dir",
        default=None,
        help="Directory containing .mp3 files and manifest.json (default: tools/vieneu-server/audio)",
    )
    parser.add_argument(
        "--prefix",
        default=DEFAULT_PREFIX,
        help=f"R2 object key prefix (default: {DEFAULT_PREFIX})",
    )
    parser.add_argument(
        "--env-file",
        default=DEFAULT_ENV_FILE,
        help=f"Path to R2 credentials env file used in live mode (default: {DEFAULT_ENV_FILE})",
    )

    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview planned R2 keys, sizes, and headers locally without touching R2 or env file",
    )
    mode_group.add_argument(
        "--confirm-upload",
        action="store_true",
        help="Explicitly confirm live upload to Cloudflare R2",
    )

    parser.add_argument(
        "--force",
        action="store_true",
        help="Upload all files even if remote size/ETag already matches",
    )

    try:
        ns = parser.parse_args(argv)
    except SystemExit as exc:
        if exc.code == 0:
            raise
        raise CLIError(f"Invalid command-line arguments (exit {exc.code})") from exc

    if not ns.dry_run and not ns.confirm_upload:
        raise CLIError(
            "Refusing to run without an explicit mode: pass --dry-run to preview "
            "or --confirm-upload to perform a live R2 upload."
        )

    if ns.audio_dir is None:
        audio_dir = DEFAULT_AUDIO_DIR.resolve()
    else:
        if not isinstance(ns.audio_dir, str) or not ns.audio_dir.strip():
            raise CLIError("Invalid --audio-dir: path must be non-empty")
        audio_dir = _resolve_user_path(ns.audio_dir)

    prefix = validate_prefix(ns.prefix)

    if not isinstance(ns.env_file, str) or not ns.env_file.strip():
        raise CLIError("Invalid --env-file: path must be non-empty")
    env_file = Path(ns.env_file).expanduser().resolve()

    return SyncConfig(
        audio_dir=audio_dir,
        prefix=prefix,
        env_file=env_file,
        dry_run=bool(ns.dry_run),
        confirm_upload=bool(ns.confirm_upload),
        force=bool(ns.force),
    )


def resolve_inside_dir(audio_dir: Path, filename: str, *, allow_manifest: bool = False) -> Path:
    """Resolve a single-segment filename strictly inside audio_dir."""
    if not isinstance(filename, str):
        raise SetupError(f"Invalid filename type: {type(filename).__name__}")
    if allow_manifest and filename == "manifest.json":
        pass
    elif not SAFE_MP3_FILE_RE.fullmatch(filename):
        raise SetupError(
            f"Unsafe manifest file {filename!r}: expected single-segment ^[A-Za-z0-9_-]+\\.mp3$"
        )
    base_resolved = audio_dir.resolve()
    candidate = audio_dir / filename
    if candidate.is_symlink():
        raise SetupError(f"Refusing symlink path: {candidate}")
    resolved = candidate.resolve()
    if resolved.parent != base_resolved:
        raise SetupError(f"Path escaped audio_dir: {filename!r}")
    return resolved


def story_sort_key(story_id: str) -> tuple[int, int, str]:
    match = STORY_ID_RE.fullmatch(story_id)
    if match:
        return (int(match.group(1)), int(match.group(2)), story_id)
    return (sys.maxsize, sys.maxsize, story_id)


def build_upload_plan(audio_dir: Path, prefix: str) -> tuple[list[PlannedUpload], PlannedUpload]:
    """Validate manifest.json + local MP3 files and build deterministic upload plan."""
    if not audio_dir.is_dir():
        raise SetupError(f"Audio directory not found: {audio_dir}")

    manifest_path = resolve_inside_dir(audio_dir, "manifest.json", allow_manifest=True)
    if not manifest_path.is_file():
        raise SetupError(f"Manifest file not found: {manifest_path}")

    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SetupError(f"Failed to parse manifest {manifest_path}: {exc}") from exc

    if not isinstance(raw, list) or not raw:
        raise SetupError(f"Manifest {manifest_path} must be a non-empty JSON array")

    seen_ids: set[str] = set()
    validated_entries: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise SetupError(f"Manifest entry[{idx}] must be a JSON object")
        story_id = entry.get("id")
        if not isinstance(story_id, str) or not STORY_ID_RE.fullmatch(story_id):
            raise SetupError(f"Manifest entry[{idx}] has invalid id {story_id!r}")
        if story_id in seen_ids:
            raise SetupError(f"Duplicate id in manifest: {story_id!r}")
        seen_ids.add(story_id)

        file_name = entry.get("file")
        if not isinstance(file_name, str) or not SAFE_MP3_FILE_RE.fullmatch(file_name):
            raise SetupError(
                f"Manifest entry {story_id!r} has invalid file {file_name!r} (expected .mp3)"
            )
        expected_mp3 = f"{story_id}.mp3"
        if file_name != expected_mp3:
            raise SetupError(
                f"Manifest entry {story_id!r} file {file_name!r} does not match expected {expected_mp3!r}"
            )
        mp3_path = resolve_inside_dir(audio_dir, file_name)
        if not mp3_path.is_file():
            raise SetupError(f"Referenced MP3 file missing on disk: {mp3_path}")
        actual_size = mp3_path.stat().st_size
        if actual_size <= 0:
            raise SetupError(f"Referenced MP3 file is empty: {mp3_path}")

        recorded_bytes = entry.get("bytes")
        if isinstance(recorded_bytes, int) and not isinstance(recorded_bytes, bool):
            if recorded_bytes != actual_size:
                raise SetupError(
                    f"Size mismatch for {file_name}: manifest bytes={recorded_bytes}, disk={actual_size}"
                )

        validated_entries.append({"id": story_id, "path": mp3_path, "size": actual_size})

    validated_entries.sort(key=lambda item: story_sort_key(item["id"]))

    mp3_uploads = [
        PlannedUpload(
            key=f"{prefix}/{item['id']}.mp3",
            local_path=item["path"],
            size_bytes=item["size"],
            content_type=MP3_CONTENT_TYPE,
            cache_control=MP3_CACHE_CONTROL,
            kind="audio",
        )
        for item in validated_entries
    ]

    manifest_size = manifest_path.stat().st_size
    if manifest_size <= 0:
        raise SetupError(f"Manifest file is empty: {manifest_path}")

    manifest_upload = PlannedUpload(
        key=f"{prefix}/manifest.json",
        local_path=manifest_path,
        size_bytes=manifest_size,
        content_type=MANIFEST_CONTENT_TYPE,
        cache_control=MANIFEST_CACHE_CONTROL,
        kind="manifest",
    )
    return mp3_uploads, manifest_upload


def scrub_secrets(text: str, secrets_to_scrub: Iterable[str] = ()) -> str:
    """Redact sensitive R2 credentials and account endpoint hostnames from text."""
    redacted = str(text)
    values = sorted(
        {val for val in secrets_to_scrub if isinstance(val, str) and len(val) >= 4},
        key=len,
        reverse=True,
    )
    for val in values:
        redacted = redacted.replace(val, "[REDACTED]")
    redacted = R2_ENDPOINT_HOST_RE.sub("[REDACTED].r2.cloudflarestorage.com", redacted)
    return redacted


def load_r2_env_file(env_path: Path) -> dict[str, str]:
    """Read R2 credentials from env_path without exposing contents on error."""
    if not env_path.is_file():
        raise SetupError(f"R2 env file not found: {env_path}")
    try:
        raw_lines = env_path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise SetupError(f"Unable to read R2 env file {env_path}: {exc}") from exc

    parsed: dict[str, str] = {}
    for line_no, raw_line in enumerate(raw_lines, start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export "):].strip()
        if "=" not in line:
            raise SetupError(f"Malformed line {line_no} in R2 env file {env_path}")
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key:
            parsed[key] = value

    missing = [k for k in REQUIRED_ENV_KEYS if not parsed.get(k)]
    if missing:
        raise SetupError(
            f"R2 env file {env_path} is missing required non-empty key(s): {', '.join(missing)}"
        )
    return {k: parsed[k] for k in REQUIRED_ENV_KEYS}


def compute_file_md5_hex(path: Path) -> str:
    """Compute lowercase MD5 hex digest for single-part S3/R2 ETag comparison."""
    hasher = hashlib.md5()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def list_existing_objects(client: Any, bucket: str, prefix: str) -> dict[str, tuple[int, str]]:
    """List existing objects under <prefix>/ returning {key: (size, etag_no_quotes)}."""
    existing: dict[str, tuple[int, str]] = {}
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix=f"{prefix}/"):
        for obj in page.get("Contents", []) or []:
            key = obj.get("Key")
            size = obj.get("Size")
            etag = str(obj.get("ETag") or "").strip('"').lower()
            if isinstance(key, str) and isinstance(size, int):
                existing[key] = (size, etag)
    return existing


def should_upload_object(
    item: PlannedUpload,
    existing_map: dict[str, tuple[int, str]],
    *,
    force: bool,
) -> bool:
    """Return True if object is missing, changed (size or single-part MD5), or --force."""
    if force:
        return True
    remote = existing_map.get(item.key)
    if remote is None:
        return True
    remote_size, remote_etag = remote
    if remote_size != item.size_bytes:
        return True
    if remote_etag and "-" not in remote_etag:
        local_md5 = compute_file_md5_hex(item.local_path)
        return remote_etag != local_md5
    return False


def upload_single_object(client: Any, bucket: str, item: PlannedUpload) -> None:
    """Upload a single local file to R2 with exact Content-Type and Cache-Control."""
    with open(item.local_path, "rb") as handle:
        client.put_object(
            Bucket=bucket,
            Key=item.key,
            Body=handle,
            ContentType=item.content_type,
            CacheControl=item.cache_control,
        )


def print_dry_run(mp3_uploads: list[PlannedUpload], manifest_upload: PlannedUpload, prefix: str) -> None:
    """Print deterministic dry-run preview without touching R2 or reading secrets."""
    total_mp3_bytes = sum(item.size_bytes for item in mp3_uploads)
    print(f"DRY RUN: prefix={prefix!r} mp3_count={len(mp3_uploads)} total_mp3_bytes={total_mp3_bytes}")
    for idx, item in enumerate(mp3_uploads, start=1):
        print(
            f"  [{idx}/{len(mp3_uploads)}] key={item.key} bytes={item.size_bytes} "
            f"Content-Type={item.content_type!r} Cache-Control={item.cache_control!r}"
        )
    print(
        f"  [LAST] key={manifest_upload.key} bytes={manifest_upload.size_bytes} "
        f"Content-Type={manifest_upload.content_type!r} Cache-Control={manifest_upload.cache_control!r}"
    )


def run(argv: list[str]) -> int:
    """Main entrypoint returning process exit code."""
    _configure_stdio_utf8()

    try:
        config = parse_args(argv)
    except CLIError as exc:
        print(f"CLI error: {exc}", file=sys.stderr, flush=True)
        return 2

    secret_values: list[str] = []
    try:
        mp3_uploads, manifest_upload = build_upload_plan(config.audio_dir, config.prefix)

        if config.dry_run:
            print_dry_run(mp3_uploads, manifest_upload, config.prefix)
            return 0

        env_cfg = load_r2_env_file(config.env_file)
        account_id = env_cfg["R2_ACCOUNT_ID"]
        access_key = env_cfg["R2_ACCESS_KEY_ID"]
        secret_key = env_cfg["R2_SECRET_ACCESS_KEY"]
        bucket = env_cfg["R2_BUCKET"]
        endpoint_url = f"https://{account_id}.r2.cloudflarestorage.com"
        secret_values.extend([account_id, access_key, secret_key, endpoint_url])

        try:
            import boto3
        except Exception as exc:
            raise SetupError(f"boto3 is required for live R2 upload: {exc}") from exc

        client = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            region_name="auto",
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
        )

        existing_map = (
            {}
            if config.force
            else list_existing_objects(client, bucket, config.prefix)
        )

        uploaded_mp3 = 0
        skipped_mp3 = 0
        for idx, item in enumerate(mp3_uploads, start=1):
            if should_upload_object(item, existing_map, force=config.force):
                upload_single_object(client, bucket, item)
                uploaded_mp3 += 1
                print(
                    f"[{idx}/{len(mp3_uploads)}] status=uploaded key={item.key} bytes={item.size_bytes}",
                    flush=True,
                )
            else:
                skipped_mp3 += 1
                print(
                    f"[{idx}/{len(mp3_uploads)}] status=skip key={item.key} bytes={item.size_bytes}",
                    flush=True,
                )

        if should_upload_object(manifest_upload, existing_map, force=config.force):
            upload_single_object(client, bucket, manifest_upload)
            manifest_status = "uploaded"
        else:
            manifest_status = "skip"

        print(
            f"[LAST] status={manifest_status} key={manifest_upload.key} bytes={manifest_upload.size_bytes}",
            flush=True,
        )
        print(
            f"Summary: mp3_uploaded={uploaded_mp3} mp3_skipped={skipped_mp3} "
            f"manifest={manifest_status} bucket={bucket}",
            flush=True,
        )
        return 0
    except SetupError as exc:
        print(f"Setup error: {scrub_secrets(str(exc), secret_values)}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("Interrupted by user (Ctrl-C).", file=sys.stderr, flush=True)
        return 130
    except Exception as exc:
        safe_msg = scrub_secrets(str(exc) or exc.__class__.__name__, secret_values)
        print(f"R2 sync error: {safe_msg}", file=sys.stderr, flush=True)
        return 1


def main() -> int:
    try:
        return run(sys.argv[1:])
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 0


if __name__ == "__main__":
    sys.exit(main())
