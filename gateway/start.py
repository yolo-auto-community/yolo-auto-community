import http.client
import json
import os
import select
import signal
import socket
import subprocess
import sys
import time


SOCKET = '/run/yolo-gateway/control.sock'
POLICIES = ('cache_aware', 'round_robin', 'random', 'power_of_two')
LIMITS = {
    'concurrency': (1, 4096),
    'queueSize': (0, 65536),
    'queueTimeout': (1, 3600),
    'requestTimeout': (1, 86400),
    'balanceThreshold': (1, 4096),
}


def validate(config):
    if not isinstance(config, dict) or set(config) != {'admin', 'inference', 'settings'}:
        raise ValueError
    for key in (config['admin'], config['inference']):
        if not isinstance(key, str) or not 16 <= len(key) <= 512 or not all('!' <= c <= '~' for c in key):
            raise ValueError
    settings = config['settings']
    if config['admin'] == config['inference'] or not isinstance(settings, dict):
        raise ValueError
    if set(settings) != {'policy', *LIMITS} or settings['policy'] not in POLICIES:
        raise ValueError
    for name, (low, high) in LIMITS.items():
        if type(settings[name]) is not int or not low <= settings[name] <= high:
            raise ValueError


def router(config):
    from sglang_router.launch_router import launch_router, parse_router_args

    settings = config['settings']
    args = parse_router_args([
        '--host', '127.0.0.1', '--port', '30000',
        '--prometheus-host', '127.0.0.1', '--prometheus-port', '29000',
        '--enable-igw', '--history-backend', 'none', '--disable-health-check',
        '--shutdown-grace-period-secs', '180', '--log-level', 'warn',
        '--policy', settings['policy'],
        '--balance-abs-threshold', str(settings['balanceThreshold']),
        '--max-concurrent-requests', str(settings['concurrency']),
        '--queue-size', str(settings['queueSize']),
        '--queue-timeout-secs', str(settings['queueTimeout']),
        '--request-timeout-secs', str(settings['requestTimeout']),
    ])
    args.api_key = config['inference']
    args.control_plane_api_keys = [('fleet', 'Fleet', config['admin'], 'admin')]
    launch_router(args)


def stop(child):
    if child is not None and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=185)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def start(config):
    # Refuse to send management credentials to an unrelated listener.
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind(('127.0.0.1', 30000))
    child = subprocess.Popen([sys.executable, '-B', __file__, '--router'], stdin=subprocess.PIPE)
    try:
        with child.stdin:
            child.stdin.write(json.dumps(config).encode())
        deadline = time.monotonic() + 60
        while child.poll() is None and time.monotonic() < deadline:
            api = http.client.HTTPConnection('127.0.0.1', 30000, timeout=2)
            try:
                api.request('GET', '/workers', headers={'Authorization': 'Bearer ' + config['admin']})
                if api.getresponse().status == 200:
                    return child
                break
            except ConnectionRefusedError:
                time.sleep(0.25)
            finally:
                api.close()
        raise OSError('SGLang did not start')
    except (OSError, http.client.HTTPException):
        stop(child)
        raise


def serve(listener):
    child = config = watcher = None
    try:
        while child is None or child.poll() is None:
            if not select.select([listener], [], [], 1)[0]:
                continue
            client, _ = listener.accept()
            client.settimeout(5)
            try:
                with client.makefile('rb') as reader:
                    line = reader.readline(8192)
                    if not line.endswith(b'\n'):
                        continue
                    desired = json.loads(line)
                if desired is not None:
                    validate(desired)
                if desired != config:
                    # A closed watch tells the app to restore its last committed
                    # settings and worker inventory after a crash or failed apply.
                    if watcher:
                        watcher.close()
                    stop(child)
                    child = config = None
                    if desired is not None:
                        child = start(desired)
                    config = desired
                client.sendall(b'Y')
                if watcher:
                    watcher.close()
                watcher = client
            except (ValueError, OSError, http.client.HTTPException):
                print('Gateway control request failed', file=sys.stderr)
            finally:
                if watcher is not client:
                    client.close()
    finally:
        stop(child)


def shutdown(*_):
    raise SystemExit


if __name__ == '__main__':
    if sys.argv[1:] == ['--router']:
        router(json.load(sys.stdin))
    else:
        signal.signal(signal.SIGTERM, shutdown)
        if os.path.exists(SOCKET):
            os.unlink(SOCKET)
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(SOCKET)
            os.chmod(SOCKET, 0o660)
            listener.listen(4)
            serve(listener)
