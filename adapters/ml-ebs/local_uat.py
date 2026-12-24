"""Local Agent UAT boot guard. Parse settings without shell evaluation. Run bounded, fixed JDBC checks."""
import hashlib
import fcntl
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import sys
import tempfile

import subprocess
import json

HERE = Path(__file__).resolve().parent
ROOT = Path.cwd()
PROFILE = json.loads((HERE / "profile.json").read_text())


def dependency(group, name):
    root = Path.home() / '.m2/repository' / group / name
    files = sorted((p for p in root.glob('*/*.jar') if p.name == name + '-' + p.parent.name + '.jar'),
                   key=lambda p: p.stat().st_mtime)
    if not files:
        fail('DEPENDENCY_' + name.upper().replace('-', '_'))
    return str(files[-1])


def probe(env, check):
    if check not in ('health', 'receipts', 'ar-apply', 'ar-push'):
        fail('UNKNOWN_QUERY')
    try:
        result = subprocess.run(['java', '-cp', dependency('com/oracle/database/jdbc', 'ojdbc11'),
                                 str(HERE / 'Probe.java'), check], env=env, timeout=40,
                                 check=True, capture_output=True, text=True)
    except subprocess.SubprocessError:
        fail('DATABASE')
    stats = dict(line.split('=', 1) for line in result.stdout.splitlines()
                 if re.fullmatch(r'[A-Z_]+=[0-9]+', line))
    if env.get('PANEL_ACCESS') == 'business' and stats.get('WRITE_OK') != '1':
        fail('WRITE_DATABASE')
    if stats.get('APP_OK') != '1' or stats.get('EBS_OK') != '1':
        fail('DATABASE')
    if check in ('ar-push', 'ar-apply'):
        if stats.get('DEPENDENCY_VALID_COUNT') != ('6' if check == 'ar-apply' else '2'):
            fail('PACKAGE_INVALID_OR_MISSING')
        if check == 'ar-apply' and any(not int(stats.get(k, 0)) for k in
                                       ('DEPENDENCY_GRANTS', 'DEPENDENCY_SYNONYMS')):
            fail('APPLY_GRANT_OR_SYNONYM')
    if check == 'receipts' and (int(stats.get('RECEIPTS_TOTAL',0)) <= 10 or
        any(int(stats.get('RECEIPTS_'+k,0))<2 for k in ('DATES','STATUSES'))):
        fail('SAMPLES')
    print(json.dumps(stats), flush=True)


def install_guard(env, storage):
    classes = storage / '.guard'
    classes.mkdir(mode=0o700, exist_ok=False)
    jars = [dependency('org/springframework', 'spring-'+n) for n in
            ('core','beans','context','jdbc','web','jcl')]
    jars.extend(dependency('com/fasterxml/jackson/core', 'jackson-' + name)
                for name in ('core', 'databind', 'annotations'))
    jars.extend([dependency('com/baomidou','dynamic-datasource-spring'),
                 dependency('org/apache/tomcat/embed','tomcat-embed-core')])
    subprocess.run(['javac','-proc:none','-d',str(classes),'-cp',os.pathsep.join(jars),
                    *(str(HERE / name) for name in ('Guard.java','LocalUatFilter.java','LocalUatReadOnly.java'))],
                   check=True, timeout=30)
    # Missing guard classes must prevent startup, including when Maven ignores the extra classpath.
    if any(c.isspace() for c in str(classes)):
        fail('CLASSPATH')
    env['MAVEN_ARGS'] = '-Dspring-boot.run.additional-classpath-elements=' + str(classes)
    env['SPRING_MAIN_SOURCES'] = 'panel.uat.Guard'
    env.pop('EBS_UAT_READ_ONLY', None)

DB_FIELDS = ('HOST', 'PORT', 'SERVICE', 'USERNAME', 'PASSWORD')
CAS = ('EBS_CAS_SERVER_URL', 'EBS_CAS_APP_ID', 'EBS_CAS_APP_SECRET')
RUN_ID = re.compile(r'[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}')


def fail(code):
    sys.exit('EBS_PREFLIGHT_' + code)


def settings(path, business=False):
    if not path.is_absolute() or not path.is_file():
        fail('ENV_FILE')
    values = {}
    for line in path.read_text(encoding='utf-8').splitlines():
        match = re.fullmatch(r'\s*(?:export\s+)?([A-Z0-9_]+)=(.*)', line)
        if not match:
            continue
        key, raw = match.groups()
        if key == 'EBS_WRITE_DB_PASSWORD' and not business:
            continue
        # A hash inside a value is literal. Only a separate token starts a comment.
        parts = shlex.split(raw, comments=False)
        if len(parts) > 1 and parts[1].startswith('#'):
            parts = parts[:1]
        if len(parts) > 1 or '$(' in raw or '`' in raw:
            fail('ENV_FORMAT')
        values[key] = parts[0] if parts else ''
    return values


def endpoint_digest(values):
    # Only the previously verified UAT destination, never a goal-provided endpoint.
    endpoints = []
    for pool in ('APP', 'READ', 'WRITE'):
        parts = [values.get('EBS_' + pool + '_DB_' + k, '') for k in ('HOST', 'PORT', 'SERVICE')]
        if not all(parts) or not parts[1].isdigit():
            fail('UAT_DESTINATION')
        endpoints.append(parts)
    if endpoints.count(endpoints[0]) != 3:
        fail('UAT_DESTINATION')
    return hashlib.sha256(json.dumps([endpoints, values.get('EBS_CAS_SERVER_URL'),
        values.get('EBS_APP_DB_SCHEMA', 'CUX')], separators=(',', ':')).encode()).hexdigest()


def prepare(source):
    run = source.get('EBS_UAT_RUN_ID', '')
    if not RUN_ID.fullmatch(run):
        fail('RUN_ID')
    business = source.get('PANEL_ACCESS') == 'business'
    values = settings(Path(source.get('EBS_ENV_FILE', ROOT / '.env')), business)
    if business:
        pin = Path.home() / '.dsh/superagent/ml-ebs-uat.sha256'
        if (not pin.is_file() or pin.is_symlink() or pin.stat().st_uid != os.getuid()
                or pin.stat().st_mode & 0o077 or pin.read_text().strip() != endpoint_digest(values)):
            fail('UAT_DESTINATION')
        if any(not values.get('EBS_WRITE_DB_' + k) for k in DB_FIELDS):
            fail('WRITE_CONFIG')
    if values.get('SPRING_PROFILES_ACTIVE', 'dev') != 'dev':
        fail('PROFILE')
    if values.get('EBS_CAS_ENABLED', 'true') != 'true':
        fail('CAS_DISABLED')
    env = {k: source[k] for k in ('HOME', 'PATH', 'USER', 'LANG', 'TMPDIR', 'JAVA_HOME',
                                   'PNPM_HOME', 'MAVEN_HOME') if k in source}
    for key in (*CAS, 'EBS_JWT_SECRET', *('EBS_APP_DB_' + field for field in DB_FIELDS)):
        if not values.get(key):
            fail('MISSING_CONFIG')
        env[key] = values[key]
    env['EBS_APP_DB_SCHEMA'] = values.get('EBS_APP_DB_SCHEMA', 'CUX')
    forbidden = {'APPS', 'SYS', 'SYSTEM', 'APPLSYS', 'EBS_WRITE',
                 values.get('EBS_WRITE_DB_USERNAME', '').upper(),
                 source.get('EBS_WRITE_DB_USERNAME', '').upper()}
    if env['EBS_APP_DB_USERNAME'].upper() in forbidden:
        fail('MASTER_CREDENTIAL')
    forbidden.add(env['EBS_APP_DB_USERNAME'].upper())
    # Resolve credentials as one pair. A partial override must never mix in a fallback password.
    pair = ('EBS_UAT_READ_DB_USERNAME', 'EBS_UAT_READ_DB_PASSWORD')
    read = source if any(k in source for k in pair) else values
    prefix = 'EBS_UAT_READ_DB_' if any(k in read for k in pair) else 'EBS_READ_DB_'
    access = source.get('PANEL_ACCESS', 'read')
    ids = source.get('PANEL_TEST_IDS', '')
    if ids and not re.fullmatch(r'[1-9][0-9]{0,18}(?:,[1-9][0-9]{0,18}){0,29}', ids):
        fail('TEST_IDS')
    env.update(PANEL_ACCESS=access, PANEL_TEST_IDS=ids, EBS_UAT_READ_ONLY='true')
    shared_import = (access == 'import' and prefix == 'EBS_READ_DB_' and
                     source.get('PANEL_SHARED_READER') == 'strict')
    if access in ('business', 'read', 'receipts', 'invoices') or shared_import:
        read = values
        prefix = 'EBS_READ_DB_'
    elif source.get('PANEL_ACCESS') != 'import' or prefix != 'EBS_UAT_READ_DB_':
        fail('READ_ONLY_REQUIRED')
    if prefix == 'EBS_READ_DB_':
        forbidden = {'SYS', 'SYSTEM', 'APPLSYS', 'EBS_WRITE', env['EBS_APP_DB_USERNAME'].upper()}
        env.update(EBS_UAT_READ_ONLY='true', EBS_IMPORT_SCHEDULING_ENABLED='false',
                   EBS_IMPORT_PARSEWORKER_ENABLED='false', EBS_IMPORT_PARSE_WORKER_ENABLED='false',
                   EBS_IMPORT_ENABLED='false',
                   EBS_APPROVAL_HEALTHCHECK_CRON='-', EBS_APPROVAL_HEALTH_CHECK_CRON='-',
                   EBS_FND_REQUEST_POLL_ENABLED='false', EBS_GL_REVALUATION_POLL_ENABLED='false')
    if shared_import:
        for key in ('EBS_IMPORT_PARSEWORKER_ENABLED', 'EBS_IMPORT_PARSE_WORKER_ENABLED', 'EBS_IMPORT_ENABLED'):
            env.pop(key, None)
    user = read.get(prefix + 'USERNAME', '')
    if not re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_$#]*', user) or user.upper() in forbidden or not read.get(prefix + 'PASSWORD'):
        fail('READ_ONLY_REQUIRED')
    for field in DB_FIELDS:
        key = 'EBS_UAT_READ_DB_' + field
        value = read[prefix + field] if field in ('USERNAME', 'PASSWORD') else source.get(
            key, values.get(key, values.get('EBS_READ_DB_' + field)))
        if prefix == 'EBS_READ_DB_':
            value = values.get(prefix + field)
        if not value:
            fail('MISSING_CONFIG')
        # All logical EBS pools require initialization. Never copy the write password.
        env['EBS_READ_DB_' + field] = env['EBS_WRITE_DB_' + field] = value
    for key, default in [('SERVER_PORT', '8080'), ('FRONTEND_PORT', '5173')]:
        port = source.get(key, default)
        if not port.isdigit() or not 1 <= int(port) <= 65535:
            fail('PORT')
        env[key] = str(int(port))
    if env['SERVER_PORT'] == env['FRONTEND_PORT']:
        fail('PORT')
    storage = Path(source.get('EBS_IMPORT_STORAGE_ROOT', ROOT / 'logs' / 'uat' / run / 'imports'))
    if not storage.is_absolute() or '..' in storage.parts or storage.is_symlink():
        fail('STORAGE')
    parent = next(p for p in (storage, *storage.parents) if p.exists())
    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        fail('STORAGE')
    if storage.exists() and (storage.stat().st_mode & 0o077 or storage.stat().st_uid != os.getuid()):
        fail('STORAGE')
    if storage.exists() and any(storage.iterdir()):
        marker = storage / '.uat-run'
        if marker.is_symlink() or not marker.is_file() or marker.read_text() != run:
            fail('STORAGE_OWNER')
    env.update(EBS_IMPORT_STORAGE_ROOT=str(storage), EBS_TASK_NAMESPACE=run,
               SPRING_PROFILES_ACTIVE='dev', FLYWAY_ENABLED='true', SERVER_ADDRESS='127.0.0.1',
               EBS_CAS_ENABLED='true', EBS_CAS_SERVICE_URL='http://127.0.0.1:' + env['FRONTEND_PORT'] + '/login')
    for flag in ('IMPORT_SUBMISSION', 'IMPORT_EXECUTION', 'IMPORT_RETENTION', 'AP_PUSH_AUTO',
                 'REVAL_POLL', 'GL_JOURNAL_POLL', 'DASHBOARD_POLL'):
        env['EBS_' + flag + '_ENABLED'] = 'false'
    if business:
        # The application owns business writes. The agent's database probe stays read-only.
        for field in DB_FIELDS:
            key = 'EBS_WRITE_DB_' + field
            env[key] = values[key]
        env.pop('EBS_UAT_READ_ONLY', None)
        for flag in ('IMPORT', 'IMPORT_SUBMISSION', 'IMPORT_EXECUTION', 'IMPORT_PARSEWORKER', 'IMPORT_PARSE_WORKER'):
            env['EBS_' + flag + '_ENABLED'] = 'true'
    return env


def main(args):
    if args not in ([], ['--preflight'], ['health'], ['receipts']):
        fail('ARGUMENT')
    env = prepare(os.environ)
    if args and args[0] in ('health', 'receipts'):
        return probe(env, args[0])
    if args:
        probe(env, os.environ.get('PANEL_CHECK', 'health'))
    for tool in ('javac','java', 'mvn', 'node', 'pnpm', 'curl'):
        if not shutil.which(tool):
            fail('TOOL_' + tool.upper())
    for key in ('SERVER_PORT', 'FRONTEND_PORT'):
        with socket.socket() as sock:
            try:
                sock.bind(('127.0.0.1', int(env[key])))
            except OSError:
                fail('PORT_UNAVAILABLE')
    if args:
        print('[dev] PREFLIGHT_OK')
        return
    os.umask(0o077)
    lock = Path(tempfile.gettempdir()) / ('ml-ebs-uat-%d.lock' % os.getuid())
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    if os.fstat(fd).st_uid != os.getuid():
        fail('LOCK_OWNER')
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        fail('ACCOUNTS_BUSY')
    os.set_inheritable(fd, True)
    storage = Path(env['EBS_IMPORT_STORAGE_ROOT'])
    storage.mkdir(parents=True, exist_ok=True)
    marker = storage / '.uat-run'
    if not marker.exists() and not any(storage.iterdir()):
        marker.write_text(env['EBS_TASK_NAMESPACE'])
    if marker.is_symlink() or not marker.is_file() or marker.read_text() != env['EBS_TASK_NAMESPACE']:
        fail('STORAGE_OWNER')
    env.update(EBS_ENV_FILE='/dev/null', VITE_HOST='127.0.0.1', VITE_STRICT_PORT='true',
               EBS_IMPORT_PARSE_NAMESPACE=env['EBS_TASK_NAMESPACE'])
    if env.get('EBS_UAT_READ_ONLY'):
        install_guard(env, storage)
    os.execve('/bin/bash', ['bash', str(ROOT / PROFILE['launcher'])], env)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, ValueError):
        fail('ENV_OR_IO')
