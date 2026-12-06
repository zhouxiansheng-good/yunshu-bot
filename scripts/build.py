"""Build the complete R44.3 Windows ZIP. Requires Python 3.11+ and Node.js 20+."""
import argparse
import gzip
import hashlib
import json
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from release_boundary import check_release_name, release_files

ROOT = Path(__file__).resolve().parents[1]
def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))
def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()
def verified(path, entry):
    return path.is_file() and path.stat().st_size == entry['bytes'] and sha(path) == entry['sha256']
def acquire(entry, local, cache, offline=False):
    if local is not None and verified(local, entry):
        return local
    dest = cache / entry['sha256']
    if verified(dest, entry):
        return dest
    if offline:
        raise ValueError('Verified local asset unavailable in offline build: ' + entry['path'])
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as temp:
        staged = Path(temp.name)
    try:
        with urllib.request.urlopen(entry['url'], timeout=180) as source, staged.open('wb') as output:
            shutil.copyfileobj(source, output, 1024 * 1024)
        if not verified(staged, entry):
            raise ValueError('Upstream checksum mismatch for ' + entry['path'])
        staged.replace(dest)
    finally:
        staged.unlink(missing_ok=True)
    return dest
DEVELOPMENT_ONLY = {'packages/desktop/components/coding/provider-resilience.test.mjs'}

def verify_release_tree(root, relative, approved):
    prefix = relative + '/'
    remaining = {name for name in approved if name.startswith(prefix)}
    for name, _ in release_files(root/relative):
        full = prefix + name
        if full not in approved and full not in DEVELOPMENT_ONLY:
            raise ValueError('Unlisted release asset; review build inputs before packaging')
        remaining.discard(full)
    # An allowlisted dependency can be deleted without leaving an unlisted file.
    if remaining:
        raise ValueError('Missing listed release asset: ' + min(remaining))

def pack(package_dir, output, extras):
    sources = {name: path for name,path in release_files(package_dir)
               if 'packages/'+package_dir.name+'/'+name not in DEVELOPMENT_ONLY}
    for name in extras:
        check_release_name(name)
    sources.update(extras)
    with output.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', compresslevel=5, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode='w|', format=tarfile.PAX_FORMAT) as tar:
            for name, source in sorted(sources.items()):
                info = tarfile.TarInfo('package/' + name)
                info.size = source.stat().st_size
                info.mode = 0o755 if name.endswith(('.exe', '.node')) else 0o644
                with source.open('rb') as data:
                    tar.addfile(info, data)
def bundle(folder, output):
    files = sorted(release_files(folder))
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as temp:
        staged = Path(temp.name)
    try:
        with zipfile.ZipFile(staged, 'w', allowZip64=True) as archive:
            for name, f in files:
                kind = zipfile.ZIP_STORED if f.suffix == '.tgz' else zipfile.ZIP_DEFLATED
                info = zipfile.ZipInfo(name, (2026, 11, 20, 0, 0, 0))
                info.compress_type = kind
                with f.open('rb') as source, archive.open(info, 'w', force_zip64=True) as dest:
                    shutil.copyfileobj(source, dest, 1024 * 1024)
        staged.replace(output)
    finally:
        staged.unlink(missing_ok=True)
def check_ui_lifecycles():
    """Source-only release gate. No browser, profile, model, or prebuilt cache is required."""
    suites = (
        ('united', 'check_dock_entry_lifecycle.mjs', ()),
        ('sections', 'check_desktop_section_leases.mjs', ()),
        ('voice', 'check_desktop_voice_lease.mjs', ()),
        ('voice-persona', 'check_desktop_voice_lease.mjs', ('--mixed',)),
        ('dock-reload', 'check_dock_reload_projection.mjs', ()),
    )
    counts = {}
    for label, name, flags in suites:
        script = 'scripts/v3-live/' + name
        args = ['node', script, *flags]
        call = subprocess.run(args, cwd=ROOT, capture_output=True, timeout=30)
        try:
            result = json.loads(call.stdout)
            count = len(result.get('cases') or result.get('records') or {})
        except (ValueError, TypeError, AttributeError):
            count = 0
        if call.returncode or not count or result.get('passed') is not True:
            raise RuntimeError('UI lifecycle gate failed before staging: ' + ' '.join(args))
        counts[label] = count
    return {'passed': True, 'cases': counts, 'total': sum(counts.values())}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check-ui-only', action='store_true', help='Run the dock ownership checks without fetching assets or packaging')
    parser.add_argument('--output', type=Path, default=ROOT/'dist/Yunshu-R44.3-Windows-x64.zip')
    parser.add_argument('--cache', type=Path, default=ROOT/'.build-cache')
    parser.add_argument('--offline', action='store_true', help='Use only verified local assets; never download')
    parser.add_argument('--bge-model', type=Path, help='Optional verified local model_int8.onnx')
    parser.add_argument('--speech-models', type=Path, help='Optional model directory containing silero and sensevoice-onnx')
    parser.add_argument('--background-music', type=Path, help='Personal build only: local MP3 soundtrack')
    parser.add_argument('--music-title', help='Display title for the personal soundtrack')
    args = parser.parse_args()
    if bool(args.background_music) != bool(args.music_title):
        parser.error('--background-music and --music-title must be provided together')
    if args.background_music and (args.background_music.suffix.lower() != '.mp3' or not args.background_music.is_file()):
        parser.error('The personal soundtrack must be a local MP3')
    lifecycle = check_ui_lifecycles()
    if args.check_ui_only:
        print(json.dumps(lifecycle))
        return
    approved = set(read(ROOT/'scripts/release-assets.json'))
    for relative in ('packages/desktop','packages/united','installer','licenses'):
        verify_release_tree(ROOT, relative, approved)
    args.cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.cache) as temp:
        stage = Path(temp)
        for f in (ROOT/'installer').iterdir():
            if f.is_file():
                shutil.copyfile(f, stage/f.name)
        shutil.copytree(ROOT/'licenses', stage/'licenses')
        for name in ['LICENSE', 'LICENSE-MIT-LEGACY', 'THIRD_PARTY_NOTICES.md']:
            shutil.copyfile(ROOT/name, stage/name)
        shutil.copyfile(ROOT/'README.md', stage/'README.md')
        visual_assets = stage/'docs/assets'
        visual_assets.mkdir(parents=True)
        for name in ('yunshu-bot-hero.webp', 'yunshu-bot-workbench.webp'):
            shutil.copyfile(ROOT/'docs/assets'/name, visual_assets/name)
        packages = []
        if args.background_music:
            readme = stage/'README.md'
            readme.write_text(readme.read_text('utf8').replace('云舒的原创配乐《湖畔夜曲》', '个人配乐《' + args.music_title + '》'), 'utf8')
        for kind in ['desktop', 'united']:
            package_dir = ROOT/'packages'/kind
            package = read(package_dir/'package.json')
            tgz = stage/('yunshu-dsh-' + kind + '-' + package['version'] + '.tgz')
            extras = {r['path']: acquire(r, args.bge_model, args.cache, args.offline) for r in read(ROOT/'vendor.lock.json') if r['package'] == kind}
            extras.update({name: ROOT/name for name in ('LICENSE', 'LICENSE-MIT-LEGACY')})
            if kind == 'desktop' and args.background_music:
                client = (package_dir/'client.js').read_text('utf8')
                before = "' · 湖畔夜曲 · 云舒'"
                if client.count(before) != 1:
                    raise ValueError('Cannot locate the soundtrack title')
                personal_client = stage/'personal-client.js'
                personal_client.write_text(client.replace(before, json.dumps(' · ' + args.music_title, ensure_ascii=False)), 'utf8')
                extras.update({'client.js': personal_client, 'components/avalon/media/lake-nocturne.mp3': args.background_music})
            client_entry = extras.get('client.js', package_dir/'client.js')
            subprocess.run(['node', str(ROOT/'scripts/check-client.cjs'), str(client_entry), package['name']], check=True)
            pack(package_dir, tgz, extras)
            if kind == 'desktop' and args.background_music:
                personal_client.unlink()
            packages.append(dict(name=package['name'], version=package['version'], file=tgz.name, sha256=sha(tgz), bytes=tgz.stat().st_size))
        speech = read(ROOT/'speech.lock.json')
        for row in speech:
            local = args.speech_models/row['path'] if args.speech_models else None
            f = acquire(row, local, args.cache, args.offline)
            dest = stage/'models'/row['path']
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, dest)
        manifest = dict(version='r44.3-personal' if args.background_music else 'r44.3-public', hostVersion='0.2.2-rc.5', supportedHostVersions=['0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.2'], packages=packages, speech=speech)
        (stage/'release-manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2)+'\n','utf8')
        bundle(stage, args.output)
    print(args.output, sha(args.output), flush=True)
if __name__ == '__main__':
    main()
