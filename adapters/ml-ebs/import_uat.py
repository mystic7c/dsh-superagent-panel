"""Local GL import fixtures and scoped role checks. Only run against an authorized dev instance."""
import argparse
from contextlib import contextmanager
import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import uuid

from local_uat import RUN_ID

GRANTS = '/system/user-auth/my-grants'
CONFIG = '/imports/integrator-configs/GL_JOURNAL_CREATE'
READ = 'ebs:import:batch:read'
WRITE = 'ebs:import:batch:write'
CONTROL = 'ebs:import:batch:control'
ALL = 'ebs:import:batch:view-all'
MANAGE = 'system:import:integrator:write'


def check(condition, code):
    if not condition:
        raise RuntimeError('UAT_' + code)


def request(path, body=None, method='GET'):
    # No proxies or redirects. Never put a bearer token on the command line.
    conn = HTTPConnection('127.0.0.1', int(os.environ.get('SERVER_PORT', '8080')), timeout=30)
    try:
        headers = {'Authorization': 'Bearer ' + os.environ['EBS_UAT_TOKEN']}
        if method != 'GET':
            headers.update({'Content-Type': 'application/json', 'Idempotency-Key': str(uuid.uuid4())})
        conn.request(method, '/api' + path, json.dumps(body) if body is not None else None, headers)
        response = conn.getresponse()
        check(response.status == 200, 'HTTP_%d' % response.status)
        value = json.load(response)
        check(value['code'] == 200, 'API_FAILED')
        return value.get('data')
    finally:
        conn.close()


def permissions(identity, scenario):
    perms = set(identity['permissions'])
    actual = {p for p in perms if ':import:' in p or p == '*'}
    if scenario == 'business':
        ok = {READ, WRITE, CONTROL} <= actual and not actual.intersection({'*', ALL, MANAGE})
    elif scenario == 'audit':
        ok = actual == {READ, ALL} and perms <= {READ, ALL, 'ebs:gl:journal:read'}
    elif scenario == 'admin':
        ok = '*' in actual or MANAGE in actual
    else:
        ok = not actual
    check(ok, 'PERMISSION_MISMATCH')


@contextmanager
def role(api, scenario, target):
    user = api('/auth/me')['username']
    check(user == ('admin' if scenario in ('audit', 'admin') else '0001911'), 'ACCOUNT')
    grants = api(GRANTS)
    previous = grants['activeGrantId']
    options = {str(g['grantId']) for g in grants['options']}
    check(previous and str(previous) in options and target in options, 'GRANT_REQUIRED')
    changed = str(previous) != target
    try:
        if changed:
            print('UAT_RESTORE_GRANT=' + str(previous), flush=True)
            api('/system/user-auth/switch-role', {'grantId': target}, 'POST')
        check(str(api(GRANTS)['activeGrantId']) == target, 'SWITCH_FAILED')
        identity = api('/auth/me')
        check(identity['username'] == user, 'ACCOUNT')
        permissions(identity, scenario)
        yield
    finally:
        active = str(api(GRANTS)['activeGrantId'])
        check(active in (target, str(previous)), 'EXTERNAL_GRANT_CHANGE')
        if changed and active == target:
            api('/system/user-auth/switch-role', {'grantId': str(previous)}, 'POST')
        check(str(api(GRANTS)['activeGrantId']) == str(previous), 'RESTORE_FAILED')


def disable_audit(api, run, role_id):
    # Never create or re-enable roles and never PUT a complete grant set.
    check(api('/auth/me')['username'] == 'admin' and role_id.isdigit(), 'ACCOUNT')
    path = '/system/role/' + role_id
    current = api(path)
    check(current['roleCode'] == 'UAT_' + run + '_AUDIT' and current['description'] == run + ' only',
          'ROLE_OWNER')
    check(not api(path + '/responsibilities'), 'ROLE_RESPONSIBILITIES')
    check(sorted(map(int, api('/system/menu/role/' + role_id))) == [1, 200, 201, 8207, 8211], 'ROLE_MENU')
    check(all(str(g['roleId']) != role_id or not g['active'] for g in api(GRANTS)['options']), 'ROLE_ACTIVE')
    if current['statusCode'] == 'ENABLED':
        data = {k: current[k] for k in ('roleName', 'roleCode', 'description', 'sortOrder')}
        api('/system/role', dict(data, id=role_id, statusCode='DISABLED', responsibilities=[]), 'PUT')
    check(api(path)['statusCode'] == 'DISABLED', 'ROLE_RESTORE_FAILED')


def draft(api, run):
    check(api('/auth/me')['username'] == 'admin', 'ACCOUNT')
    permissions(api('/auth/me'), 'admin')
    original = api(CONFIG)
    base, = [v for v in original['versions'] if v['published'] and v['deployed'] and v['source'] == 'CODE']
    name = 'UAT-' + run + '-' + uuid.uuid4().hex[:8]
    fields = ('key', 'label', 'required', 'maxLength', 'scale')
    columns = [{k: col.get(k) for k in fields} for col in base['columns']]
    data = {k: base[k] for k in ('maxRows', 'maxDocuments', 'partialAllowed')}
    path = CONFIG + '/template-versions'
    print('UAT_DRAFT_NAME=' + name, flush=True)
    created = api(path, dict(data, name=name, columns=columns, baseVersion=base['version']), 'POST')
    item, = [v for v in created['versions'] if v['name'] == name]
    check(item['source'] == 'UI' and not any(item[k] for k in ('deployed', 'published', 'enabled'))
          and all(v['version'] != item['version'] for v in original['versions']), 'DRAFT_OWNER')
    print('UAT_DRAFT_VERSION=%d CONFIG_VERSION=%d' % (item['version'], item['configVersion']), flush=True)
    current, = [v for v in api(CONFIG)['versions'] if v['version'] == item['version']]
    check(current == item, 'DRAFT_CHANGED')
    api(path + '/%d?expectedConfigVersion=%d' % (item['version'], item['configVersion']), None, 'DELETE')
    final = api(CONFIG)
    check(final['versions'] == original['versions'] and final['publishedVersion'] == original['publishedVersion'],
          'DRAFT_RESTORE_FAILED')


def samples(source, directory, run):
    # Approved two-line GL fixture retains the downloaded template metadata and test reference values.
    import openpyxl
    book = openpyxl.load_workbook(source)
    sheet = book['数据']
    keys = {c.value: c.column for c in sheet[1]}
    check(sheet.max_row == 4 and all(c.data_type != 'f' for s in book for row in s for c in row), 'SAMPLE')
    marker = 'UAT-' + run[:24] + '-' + uuid.uuid4().hex[:10]
    for row in (3, 4):
        for key in ('documentKey', 'externalDocumentId', 'batchName', 'journalName'):
            sheet.cell(row, keys[key]).value = marker
        sheet.cell(row, keys['lineKey']).value = str(row - 2)
        sheet.cell(row, keys['enteredDr']).value = 10 if row == 3 else None
        sheet.cell(row, keys['enteredCr']).value = None
        sheet.cell(row, keys['controlTotal']).value = None
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name, amount in [('invalid', 9), ('revision', 10)]:
        sheet.cell(4, keys['enteredCr']).value = amount
        book.save(directory / (name + '.xlsx'))
    book.close()


def main():
    parser = argparse.ArgumentParser()
    tasks = parser.add_subparsers(dest='task', required=True)
    sample = tasks.add_parser('samples')
    sample.add_argument('source', type=Path)
    sample.add_argument('directory', type=Path)
    scoped = tasks.add_parser('role')
    scoped.add_argument('scenario', choices=('admin', 'business', 'audit', 'denied'))
    scoped.add_argument('grant')
    scoped.add_argument('command', nargs=argparse.REMAINDER)
    tasks.add_parser('draft').add_argument('admin_grant')
    cleanup = tasks.add_parser('disable-audit')
    cleanup.add_argument('admin_grant')
    cleanup.add_argument('role_id')
    args = parser.parse_args()
    run = os.environ.get('EBS_UAT_RUN_ID', '')
    check(RUN_ID.fullmatch(run), 'RUN_ID')
    if args.task == 'samples':
        return samples(args.source, args.directory, run)
    check(os.environ.get('EBS_UAT_APPROVED_RUN') == run, 'APPROVAL')
    lock = Path(tempfile.gettempdir()) / ('ml-ebs-roles-%d.lock' % os.getuid())
    with os.fdopen(os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'r+') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.task == 'role':
            check(args.command, 'COMMAND')
            with role(request, args.scenario, args.grant):
                subprocess.run(args.command, check=True)
        else:
            with role(request, 'admin', args.admin_grant):
                if args.task == 'draft':
                    draft(request, run)
                else:
                    disable_audit(request, run, args.role_id)
    print('UAT_FIXTURE_OK')


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        main()
    except BlockingIOError:
        sys.exit('UAT_ACCOUNTS_BUSY')
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit('UAT_FIXTURE_FAILED')
