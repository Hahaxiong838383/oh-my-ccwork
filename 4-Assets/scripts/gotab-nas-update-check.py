#!/usr/bin/env python3
"""Weekly read-only FNOS-2 GoTab metadata check using home-studio's existing network and vault."""
import datetime
import fcntl
import json
import os
import re
import shlex
import subprocess
import tempfile
from pathlib import Path

STATE = Path('/home/hahaxiong83/.local/state/gotab/update-status.json')
CHECKER = Path(__file__).with_name('gotab-update-check.py')
NAS = 'hahaxiong83@192.168.1.115'
REMOTE_STATE = '/vol1/1000/docker/gotab/maintenance/update-status.json'


def save(value):
    STATE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(prefix='.update-status-', dir=STATE.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, STATE)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)


def remote(code, password):
    run = subprocess.run(
        ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10',
         NAS, 'sudo -S -p "" python3 -c ' + shlex.quote(code)],
        input=password + '\n', capture_output=True, text=True, timeout=40)
    if run.returncode:
        raise RuntimeError('remote_operation_failed')
    return json.loads(run.stdout)


def locked_main():
    result = {'checked_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'status': 'error', 'runner': 'home-studio',
              'errors': [{'source': 'runner', 'type': 'check_in_progress'}]}
    save(result)
    stage = 'vault'
    try:
        vault = subprocess.run(['/home/hahaxiong83/.local/bin/vw', 'get', 'item', '飞牛nas登录信息'],
                               capture_output=True, text=True, timeout=45)
        if vault.returncode:
            raise RuntimeError('vault_lookup_failed')
        password = json.loads(vault.stdout).get('login', {}).get('password')
        del vault
        if not isinstance(password, str) or not password:
            raise RuntimeError('vault_password_missing')
        stage = 'nas_inspect'
        snapshot = remote("""import subprocess,json
x=json.loads(subprocess.check_output(['docker','inspect','gotab-server'],text=True,timeout=15))[0]
print(json.dumps({'container_id':x['Id'],'reference':x['Config']['Image'],'running':x['State']['Running'],'paused':x['State']['Paused']}))
""", password)
        if not snapshot.get('running') or snapshot.get('paused') or not re.fullmatch(r'[0-9a-f]{64}', snapshot.get('container_id', '')):
            raise RuntimeError('invalid_running_deployment')
        stage = 'metadata_checker'
        run = subprocess.run(['/usr/bin/python3', str(CHECKER), '--current-reference', snapshot['reference'],
                              '--output', str(STATE)], capture_output=True, text=True, timeout=120)
        result = json.loads(STATE.read_text())
        result.update({'runner': 'home-studio', 'deployment_snapshot': snapshot,
                       'valid_until': (datetime.datetime.fromisoformat(result['checked_at']) + datetime.timedelta(days=8)).isoformat()})
        if run.returncode not in (0, 1) or result.get('errors') == [{'source':'runner','type':'check_in_progress'}]:
            raise RuntimeError('checker_did_not_complete')
        save(result)
        stage = 'nas_status_copy'
        code = """import subprocess,json,os,tempfile
from pathlib import Path
result = """ + repr(result) + """
x=json.loads(subprocess.check_output(['docker','inspect','gotab-server'],text=True,timeout=15))[0]
assert x['Id']==result['deployment_snapshot']['container_id'] and x['Config']['Image']==result['deployment_snapshot']['reference'] and x['State']['Running'] and not x['State']['Paused'], 'deployment_changed'
p=Path(""" + repr(REMOTE_STATE) + """)
assert p.parent.is_dir()
fd,tmp=tempfile.mkstemp(prefix='.update-status-',dir=p.parent)
try:
 os.fchmod(fd,0o600)
 with os.fdopen(fd,'w') as f:
  json.dump(result,f,ensure_ascii=False,indent=2);f.write('\\n');f.flush();os.fsync(f.fileno())
 os.replace(tmp,p)
finally:
 if os.path.exists(tmp):os.unlink(tmp)
print(json.dumps({'copied':True}))
"""
        reply = remote(code, password)
        del password
        if reply != {'copied': True}:
            raise RuntimeError('copy_not_acknowledged')
        result['nas_copy_confirmed'] = True
        save(result)
    except Exception as error:
        result['status'] = 'error'
        result.setdefault('errors', []).append({'source': stage, 'type': type(error).__name__})
        save(result)
    print(json.dumps({'status': result['status'], 'output': str(STATE),
                      'nas_copy_confirmed': result.get('nas_copy_confirmed', False)}))
    return int(result['status'] in ('error', 'unknown'))


def main():
    os.umask(0o077)
    STATE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE.parent / 'update-check.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return locked_main()


if __name__ == '__main__':
    raise SystemExit(main())
