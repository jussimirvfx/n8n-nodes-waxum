#!/usr/bin/python3
"""Install a stable release of the private Waxum package through the n8n API."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

PACKAGE = '@agenciavfx/n8n-nodes-waxum'
PACKAGE_PATH = '/community-packages/' + urllib.parse.quote(PACKAGE, safe='')
CONTAINER = 'n8n'
HOME = Path(__file__).resolve().parent
STATE_DIR = Path('/var/lib/vfx-waxum-release')
SIZE_LIMIT = 32 * 1024 * 1024


class ReleaseError(RuntimeError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def version_parts(version):
    if not isinstance(version, str) or not re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)', version):
        raise ReleaseError('A versão estável deve ter três componentes numéricos.')
    return tuple(map(int, version.split('.')))


def fetch(url, headers, *, data=None, limit=SIZE_LIMIT, timeout=15):
    verb = 'PATCH' if data is not None else 'GET'
    request = urllib.request.Request(url, headers=headers, method=verb, data=data)
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=timeout) as response:
            content = response.read(limit + 1)
    except urllib.error.HTTPError as error:
        raise ReleaseError(f'{verb} retornou HTTP {error.code}.') from None
    except (OSError, urllib.error.URLError):
        raise ReleaseError(f'Falha de comunicação durante {verb}.') from None
    if len(content) > limit:
        raise ReleaseError('A resposta excedeu o limite de tamanho.')
    return content


def docker(*args, timeout=15):
    try:
        return subprocess.run(['docker', *args], check=True, capture_output=True, timeout=timeout).stdout
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        raise ReleaseError('A verificação isolada do n8n falhou.') from None


class Deployment:
    def __init__(self, config):
        self.n8n_url = config['n8nUrl'].rstrip('/')
        self.registry = config['registryUrl'].rstrip('/') + '/'
        self.api_headers = {'X-N8N-API-KEY': config['n8nKey'], 'Content-Type': 'application/json'}
        self.registry_headers = {'Authorization': 'Bearer ' + config['registryToken']}

    def api(self, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        return json.loads(fetch(self.n8n_url + '/api/v1' + path, self.api_headers,
                                data=data, timeout=180 if data is not None else 15))

    def installed(self):
        packages = [p for p in self.api('/community-packages') if p['packageName'] == PACKAGE]
        if len(packages) != 1:
            raise ReleaseError('O pacote privado do Waxum deve estar instalado.')
        version = packages[0]['installedVersion']
        version_parts(version)
        nodes = {n['type']: n['latestVersion'] for n in packages[0]['installedNodes']}
        return {'version': version, 'nodes': nodes}

    def metadata(self, version):
        row = json.loads(fetch(self.registry + PACKAGE + '/' + version, self.registry_headers))
        if row['name'] != PACKAGE or (version != 'latest' and row['version'] != version):
            raise ReleaseError('O registro retornou um pacote ou uma versão inesperada.')
        version_parts(row['version'])
        return row

    def extract(self, metadata, folder):
        version = metadata['version']
        expected_url = self.registry + f'agenciavfx-n8n-nodes-waxum-{version}.tgz'
        dist = metadata['dist']
        if dist['tarball'] != expected_url:
            raise ReleaseError('A origem do pacote difere do registro configurado.')
        archive = fetch(expected_url, self.registry_headers)
        expected_integrity = 'sha512-' + base64.b64encode(hashlib.sha512(archive).digest()).decode()
        if dist['integrity'] != expected_integrity:
            raise ReleaseError('A integridade do pacote não confere.')
        archive_path = folder.parent / (folder.name + '.tgz')
        archive_path.write_bytes(archive)
        total = 0
        with tarfile.open(archive_path, 'r:gz') as tar:
            for member in tar:
                path = PurePosixPath(member.name)
                if path.is_absolute() or not path.parts or path.parts[0] != 'package' or '..' in path.parts:
                    raise ReleaseError('Caminho inválido no pacote.')
                target = folder.joinpath(*path.parts[1:])
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                total += member.size
                if not member.isfile() or target == folder or total > SIZE_LIMIT:
                    raise ReleaseError('Tipo de arquivo ou tamanho inválido no pacote.')
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open('xb') as output:
                    output.write(tar.extractfile(member).read())
                target.chmod(0o644)
        folder.chmod(0o755)
        for item in folder.rglob('*'):
            if item.is_dir():
                item.chmod(0o755)
        artifact = json.loads((folder / 'package.json').read_bytes())
        if any(artifact.get(key) != metadata.get(key) for key in ('name', 'version', 'n8n')):
            raise ReleaseError('O manifesto do arquivo difere do manifesto do registro.')

    @staticmethod
    def identity():
        out = docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}} {{.Image}}', CONTAINER)
        return out.decode().split()

    def pilot(self, before, candidate, image):
        with tempfile.TemporaryDirectory(prefix='waxum-pilot-') as tmp:
            folder = Path(tmp)
            folder.chmod(0o755)
            self.extract(self.metadata(before), folder / 'installed')
            self.extract(candidate, folder / 'candidate')
            result = docker('run', '--rm', '--pull=never', '--network=none', '--read-only',
                            '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=1000:1000',
                            '--memory=384m', '--cpus=0.5', '--pids-limit=64',
                            '--mount', f'type=bind,src={tmp},dst=/qa,readonly',
                            '--mount', f'type=bind,src={HOME / "pilot.cjs"},dst=/pilot.cjs,readonly',
                            '--env', 'NODE_PATH=/usr/local/lib/node_modules/n8n/node_modules',
                            '--entrypoint', '/usr/local/bin/node', image,
                            '/pilot.cjs', '/qa/installed', '/qa/candidate', timeout=75)
        return json.loads(result)

    def idle(self):
        for attempt in range(2):
            for status in ('running', 'new'):
                if self.api(f'/executions?status={status}&limit=1')['data']:
                    return False
            if attempt == 0:
                time.sleep(3)
        return True

    def install(self, version):
        self.api(PACKAGE_PATH, {'version': version, 'verify': False})

    def confirm(self, expected, identity=None):
        actual = self.installed()
        if actual != expected:
            raise ReleaseError('O n8n retornou versão ou metadados de nó diferentes do piloto.')
        disk = json.loads(docker('exec', '-u', 'node', CONTAINER, 'cat',
                                 '/home/node/.n8n/nodes/node_modules/' + PACKAGE + '/package.json'))
        if disk['name'] != PACKAGE or disk['version'] != expected['version']:
            raise ReleaseError('O pacote em disco diverge do pacote registrado pelo n8n.')
        health = json.loads(fetch(self.n8n_url + '/healthz/readiness', {}))
        if health.get('status') != 'ok':
            raise ReleaseError('O n8n não passou na verificação de disponibilidade.')
        if identity and self.identity() != identity:
            raise ReleaseError('O processo do n8n mudou durante a atualização.')


def save_state(path, value):
    temp = path.with_suffix('.tmp')
    with temp.open('w') as file:
        json.dump(value, file)
        file.flush()
        os.fsync(file.fileno())
    temp.replace(path)


def rollback(manager, journal, pending, blocked):
    before = pending['before']
    current = manager.installed()['version']
    if current not in (before['version'], pending['candidate']):
        raise ReleaseError('Houve atualização externa. A transação anterior exige revisão.')
    manager.install(before['version'])
    manager.confirm(before, pending['identity'])
    save_state(blocked, {'version': pending['candidate']})
    journal.unlink()
    raise ReleaseError(f'Atualização {pending["candidate"]} revertida para {before["version"]}.')


def deploy(manager, mode, state_dir):
    journal = state_dir / 'deployment.json'
    blocked = state_dir / 'blocked.json'
    if journal.exists():
        if mode == 'verify':
            raise ReleaseError('Há uma transação pendente de rollback.')
        rollback(manager, journal, json.loads(journal.read_bytes()), blocked)

    before = manager.installed()
    candidate = manager.metadata('latest')
    version = candidate['version']
    if version_parts(version) < version_parts(before['version']):
        print(f'Versão instalada {before["version"]} mais recente que a estável {version}.')
        return
    if mode == 'sync' and before['version'] == version:
        print(f'Waxum {version} já está atualizado.')
        return
    if mode == 'sync' and blocked.exists() and json.loads(blocked.read_bytes())['version'] == version:
        raise ReleaseError(f'A versão {version} teve falha. Permanece bloqueada para implantação.')
    if not manager.idle():
        if mode == 'verify':
            raise ReleaseError('n8n ocupado. Piloto adiado.')
        print('n8n ocupado. A próxima execução verificará a atualização.')
        return

    identity = manager.identity()
    if docker('exec', '-u', 'node', CONTAINER, 'node', '-p',
              'process.env.EXECUTIONS_MODE || "regular"').strip() != b'regular':
        raise ReleaseError('O piloto exige o perfil de execução regular do n8n.')
    manager.confirm(before, identity)
    try:
        pilot = manager.pilot(before['version'], candidate, identity[2])
        if pilot['current'] != before['nodes'][PACKAGE + '.waxum']:
            raise ReleaseError('A versão de referência do nó diverge do n8n.')
    except ReleaseError:
        if mode == 'sync':
            save_state(blocked, {'version': version})
        raise
    print(f'Piloto aprovado para os nós v{pilot["current"]} → v{pilot["latest"]}.', flush=True)
    if mode == 'verify':
        print(f'Validação da versão {version} concluída.')
        return

    fresh = manager.metadata('latest')
    if fresh['version'] != version or fresh['dist'] != candidate['dist']:
        raise ReleaseError('O canal estável mudou durante o piloto.')
    if not manager.idle():
        print('n8n ocupado após o piloto. A atualização será reavaliada na próxima execução.')
        return
    manager.confirm(before, identity)
    pending = {'before': before, 'candidate': version, 'identity': identity}
    save_state(journal, pending)
    try:
        manager.install(version)
        manager.confirm({'version': version, 'nodes': pilot['latestByType']}, identity)
    except (ReleaseError, OSError, ValueError, KeyError):
        rollback(manager, journal, pending, blocked)
    journal.unlink()
    blocked.unlink(missing_ok=True)
    print(f'Waxum {version} instalado e validado. O processo do n8n permaneceu ativo.')


def main():
    mode = os.environ.get('SSH_ORIGINAL_COMMAND', '')
    if mode not in ('verify', 'sync'):
        raise ReleaseError('Use somente verify ou sync.')
    os.umask(0o077)
    with (STATE_DIR / 'lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('Uma verificação já está em andamento.')
            return
        manager = Deployment(json.loads(Path('/etc/vfx/waxum-release.json').read_bytes()))
        deploy(manager, mode, STATE_DIR)


if __name__ == '__main__':
    try:
        main()
    except ReleaseError as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    except Exception:
        print('Falha ao validar a configuração da atualização do Waxum.', file=sys.stderr)
        sys.exit(1)
