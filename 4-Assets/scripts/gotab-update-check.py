#!/usr/bin/env python3
"""Check releases only; never pull images, recreate containers, or send notifications."""
import argparse, datetime, json, os, re, subprocess, tempfile, urllib.request
from pathlib import Path

OUTPUT = Path('/vol1/1000/docker/gotab/maintenance/update-status.json')
SHA = r'sha256:[0-9a-f]{64}'
INDEX_TYPES = {'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'}

def require(condition, reason):
    if not condition: raise ValueError(reason)

def fetch(url, headers=None):
    req = urllib.request.Request(url, headers={'Accept': 'application/json', 'User-Agent': 'GoTab-update-check', **(headers or {})})
    with urllib.request.urlopen(req, timeout=15) as response:
        require(response.status == 200, 'unexpected_http_status')
        raw = response.read(1048577)
    require(len(raw) <= 1048576, 'oversized_response')
    value = json.loads(raw)
    require(isinstance(value, dict), 'expected_object')
    return value

def date(value):
    require(isinstance(value, str) and value, 'missing_date')
    require(datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).tzinfo is not None, 'invalid_date')
    return value

def link(value, prefix):
    require(isinstance(value, str) and value.startswith(prefix) and len(value) > len(prefix), 'invalid_url')
    return value

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--current-reference', help='Actual Config.Image obtained by the caller; otherwise inspect local Docker')
    parser.add_argument('--output', type=Path, default=OUTPUT, help='Atomically replaced JSON result, mode 600')
    args = parser.parse_args()
    output = args.output
    result = {'checked_at': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'status': 'error', 'errors': []}
    current = None
    try:
        reference = args.current_reference
        if reference is None:
            run = subprocess.run(['docker', 'inspect', '--format', '{{json .Config.Image}}', 'gotab-server'], check=True, capture_output=True, text=True, timeout=15)
            reference = json.loads(run.stdout.strip())
        match = re.fullmatch(r'doxwant/gotab@(' + SHA + ')', reference) if isinstance(reference, str) else None
        if match:
            current = match.group(1)
            result['current'] = {'image': reference, 'digest': current}
        else: result['unknown_reason'] = 'container_is_not_pinned_to_an_official_doxwant_gotab_digest'
    except Exception as error: result['errors'].append({'source': 'docker_inspect', 'type': type(error).__name__})
    try:
        tag = fetch('https://hub.docker.com/v2/repositories/doxwant/gotab/tags/latest')
        require(tag.get('name') == 'latest' and isinstance(tag.get('digest'), str) and re.fullmatch(SHA, tag['digest']), 'invalid_latest_digest')
        result['dockerhub'] = {'index_digest': tag['digest'], 'updated_at': date(tag.get('tag_last_pushed') or tag.get('last_updated')), 'url': 'https://hub.docker.com/r/doxwant/gotab/tags'}
        # Resolve actual media types, so a per-architecture pin is never compared to an index.
        auth = fetch('https://auth.docker.io/token?service=registry.docker.io&scope=repository:doxwant/gotab:pull')
        token = auth.get('token')
        require(isinstance(token, str) and token, 'missing_public_registry_token')
        for digest in dict.fromkeys([tag['digest']] + ([current] if current else [])):
            manifest = fetch('https://registry-1.docker.io/v2/doxwant/gotab/manifests/' + digest, {'Authorization': 'Bearer ' + token, 'Accept': ', '.join(INDEX_TYPES)})
            if manifest.get('mediaType') not in INDEX_TYPES:
                if digest == tag['digest']: raise ValueError('latest_digest_is_not_an_image_index')
                result['unknown_reason'] = 'current_digest_is_not_an_image_index'
            else:
                entries = manifest.get('manifests')
                require(manifest.get('schemaVersion') == 2 and isinstance(entries, list) and entries
                        and all(isinstance(item, dict) and isinstance(item.get('digest'), str)
                                and re.fullmatch(SHA, item['digest']) for item in entries), 'invalid_or_empty_image_index')
        del token, auth
    except Exception as error: result['errors'].append({'source': 'dockerhub_or_registry', 'type': type(error).__name__})
    try:
        release = fetch('https://api.github.com/repos/dengxiwang/gotab-personal/releases/latest')
        version = release.get('tag_name')
        require(isinstance(version, str) and re.fullmatch(r'v?\d+(?:\.\d+){1,4}(?:[-+][A-Za-z0-9.-]+)?', version), 'invalid_version')
        result['release'] = {'version': version, 'published_at': date(release.get('published_at')), 'updated_at': date(release.get('updated_at')), 'url': link(release.get('html_url'), 'https://github.com/dengxiwang/gotab-personal/releases/tag/')}
        ref = fetch('https://api.github.com/repos/dengxiwang/gotab-personal/git/ref/heads/main')
        sha = ref.get('object', {}).get('sha')
        require(ref.get('ref') == 'refs/heads/main' and ref.get('object', {}).get('type') == 'commit'
                and isinstance(sha, str) and re.fullmatch(r'[0-9a-f]{40}', sha), 'invalid_main_ref')
        commit = fetch('https://api.github.com/repos/dengxiwang/gotab-personal/git/commits/' + sha)
        require(commit.get('sha') == sha, 'commit_ref_mismatch')
        result['main'] = {'sha': sha, 'committed_at': date(commit['committer']['date']), 'url': link(commit.get('html_url'), 'https://github.com/dengxiwang/gotab-personal/commit/')}
    except Exception as error: result['errors'].append({'source': 'github', 'type': type(error).__name__})
    if not result['errors']:
        result['status'] = 'unknown' if 'unknown_reason' in result else ('up_to_date' if current == result['dockerhub']['index_digest'] else 'update_available')
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, temporary = tempfile.mkstemp(prefix='.update-status-', dir=output.parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            json.dump(result, stream, ensure_ascii=False, indent=2)
            stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, output)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)
    print(json.dumps({'status': result['status'], 'output': str(output)}))
    return int(result['status'] == 'error')

if __name__ == '__main__':
    raise SystemExit(main())
