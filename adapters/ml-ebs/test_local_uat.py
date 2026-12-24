"""Run via python3 -B -m unittest discover -s tests -p test_local_uat.py."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).parent))
import import_uat as uat
import local_uat

ENV = """SPRING_PROFILES_ACTIVE=dev
EBS_APP_DB_USERNAME=CUX
EBS_APP_DB_PASSWORD=synthetic
EBS_APP_DB_SERVICE=fixture
EBS_APP_DB_HOST=127.0.0.1
EBS_APP_DB_PORT=1521
EBS_READ_DB_HOST=127.0.0.1
EBS_READ_DB_PORT=1521
EBS_READ_DB_SERVICE=fixture
EBS_READ_DB_USERNAME=APPS
EBS_READ_DB_PASSWORD=fixture#read # fixture
EBS_WRITE_DB_USERNAME=APPS
EBS_WRITE_DB_PASSWORD=forbidden
EBS_CAS_SERVER_URL=https://cas.invalid
EBS_CAS_APP_ID=fixture
EBS_CAS_APP_SECRET=synthetic
EBS_JWT_SECRET=synthetic
"""


class Boot(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = self.root / '.env'
        self.env.write_text(ENV)
        self.context = dict(os.environ, EBS_ENV_FILE=str(self.env), EBS_UAT_RUN_ID='run-1',
                            EBS_IMPORT_STORAGE_ROOT=str(self.root / 'imports'),
                            EBS_UAT_READ_DB_USERNAME='uat_read', EBS_UAT_READ_DB_PASSWORD='safe',
                            EBS_WRITE_DB_PASSWORD='forbidden', SERVER_PORT='39183', FRONTEND_PORT='39184')

    def test_business_environment(self):
        from unittest.mock import patch
        self.env.write_text(ENV + "EBS_WRITE_DB_HOST=127.0.0.1\nEBS_WRITE_DB_PORT=1521\nEBS_WRITE_DB_SERVICE=fixture\n")
        source = dict(self.context, PANEL_ACCESS='business')
        with patch.object(Path, 'home', return_value=self.root):
            pin = self.root / '.dsh/superagent/ml-ebs-uat.sha256'
            pin.parent.mkdir(parents=True)
            with self.assertRaisesRegex(SystemExit, 'UAT_DESTINATION'):
                local_uat.prepare(source)
            pin.write_text(local_uat.endpoint_digest(local_uat.settings(self.env)))
            pin.chmod(0o600)
            env = local_uat.prepare(source)
            self.assertNotIn('EBS_UAT_READ_ONLY', env)
            self.assertEqual(env['EBS_WRITE_DB_PASSWORD'], 'forbidden')
            self.assertNotEqual(env['EBS_WRITE_DB_PASSWORD'], env['EBS_READ_DB_PASSWORD'])
            self.assertEqual(env['EBS_IMPORT_SCHEDULING_ENABLED'], 'false')
            original = self.env.read_text()
            for changed in (original.replace('127.0.0.1', 'other'),
                            original.replace('WRITE_DB_SERVICE=fixture','WRITE_DB_SERVICE=prod'),
                            original.replace('cas.invalid', 'other.invalid')):
                self.env.write_text(changed)
                with self.assertRaisesRegex(SystemExit, 'UAT_DESTINATION'):
                    local_uat.prepare(source)

    @unittest.skipUnless(shutil.which('javac') and (Path.home()/'.m2/repository/org/springframework/spring-jdbc').exists(),
                         'requires local ml-ebs Maven dependencies')
    def test_read_query_policy(self):
        local_uat.install_guard({}, self.root)
        classes = self.root / '.guard'
        cp = os.pathsep.join([str(classes)] + [local_uat.dependency('org/springframework', 'spring-' + name)
                                              for name in ('core', 'jdbc', 'jcl')])
        src = self.root / 'QueryTest.java'
        src.write_text("""package panel.uat;
class QueryTest {
    public static void main(String[] args) {
        for (String sql : new String[]{"SELECT NVL(currency_code,'') FROM gl_ledgers WHERE ledger_id = ?",
                "/* test */ with a as (select 1 n from dual) select n from a",
                "select 'update;delete' from dual", "select /*+ FIRST_ROWS */ count(*) from ap_suppliers"})
            assert LocalUatReadOnly.permitted(sql) : sql;
        for (String sql : new String[]{"begin null; end;", "update t set a=1", "select 1 from dual; commit",
                "select * from t for /* x */ update", "with a as (select 1 from dual) delete from t",
                "select s.nextval from dual", "select 1 from dual@remote", "select 'unclosed", "call f()"})
            assert !LocalUatReadOnly.permitted(sql) : sql;
    }
}""")
        subprocess.run(['javac', '-cp', cp, '-d', str(classes), str(src)], check=True)
        subprocess.run(['java', '-ea', '-cp', cp, 'panel.uat.QueryTest'], check=True)

    def test_cux_scope(self):
        for key in ('EBS_UAT_READ_DB_USERNAME', 'EBS_UAT_READ_DB_PASSWORD'):
            self.context.pop(key)
        for domain in ('receipts', 'invoices', 'import'):
            ctx = dict(self.context, PANEL_SHARED_READER='strict', PANEL_ACCESS=domain, PANEL_TEST_IDS='12,34')
            env = local_uat.prepare(ctx)
            self.assertEqual('true', env['EBS_UAT_READ_ONLY'])
            self.assertNotIn('PANEL_RESTRICTED_READER', env)
            self.assertNotIn('forbidden', env.values())
            self.assertEqual('false', env['EBS_IMPORT_EXECUTION_ENABLED'])
            with self.assertRaises(SystemExit):
                local_uat.prepare(dict(ctx, PANEL_TEST_IDS='*'))

    def test_guard(self):
        guarded = local_uat.prepare(dict(self.context, PANEL_ACCESS='import'))
        self.assertEqual('run-1', guarded['EBS_TASK_NAMESPACE'])
        self.assertEqual('false', guarded['EBS_IMPORT_EXECUTION_ENABLED'])
        self.assertEqual('false', guarded['EBS_IMPORT_SUBMISSION_ENABLED'])
        self.assertEqual('true', guarded['FLYWAY_ENABLED'])
        self.assertEqual('safe', guarded['EBS_WRITE_DB_PASSWORD'])
        self.assertNotIn('forbidden', guarded.values())
        for override in [dict(EBS_UAT_READ_DB_USERNAME='apps'), dict(EBS_UAT_READ_DB_PASSWORD=''),
                         dict(EBS_UAT_RUN_ID='../x'), dict(FRONTEND_PORT='39183'),
                         dict(EBS_IMPORT_STORAGE_ROOT='relative')]:
            with self.assertRaises(SystemExit):
                local_uat.prepare(dict(self.context, PANEL_ACCESS='import', **override))

    def test_preflight_no_files_or_secret(self):
        for key in ('EBS_UAT_READ_DB_USERNAME', 'EBS_UAT_READ_DB_PASSWORD'):
            self.context.pop(key)
        with self.assertRaises(SystemExit):
            local_uat.prepare(dict(self.context, PANEL_ACCESS='import'))
        self.assertEqual([self.env], list(self.root.iterdir()))
        env = local_uat.prepare(self.context)
        self.assertEqual('true', env['EBS_UAT_READ_ONLY'])
        self.assertEqual('fixture#read', env['EBS_READ_DB_PASSWORD'])
        self.assertNotIn('forbidden', env.values())
        self.assertEqual('false', env['EBS_IMPORT_SCHEDULING_ENABLED'])
        self.env.write_text(ENV.replace('EBS_READ_DB_USERNAME=APPS', 'EBS_READ_DB_USERNAME=SYS'))
        with self.assertRaises(SystemExit):
            local_uat.prepare(self.context)


class Fixtures(unittest.TestCase):
    def test_restores_on_failure(self):
        state = {'activeGrantId': '1', 'options': [{'grantId': '1'}, {'grantId': '2'}]}

        def api(path, body=None, method='GET'):
            if path == uat.GRANTS:
                return state
            if path == '/auth/me':
                return {'username': 'admin', 'permissions': [uat.READ, uat.ALL]}
            self.assertEqual('/system/user-auth/switch-role', path)
            state['activeGrantId'] = body['grantId']

        with self.assertRaisesRegex(RuntimeError, 'failure'):
            with uat.role(api, 'audit', '2'):
                self.assertEqual('2', state['activeGrantId'])
                raise RuntimeError('failure')
        self.assertEqual('1', state['activeGrantId'])
        with self.assertRaisesRegex(RuntimeError, 'ACCOUNT'):
            with uat.role(api, 'business', '2'):
                self.fail()

    def test_wildcard_is_not_auditor(self):
        for scenario in ('audit', 'business', 'denied'):
            with self.assertRaisesRegex(RuntimeError, 'PERMISSION'):
                uat.permissions({'permissions': ['*']}, scenario)

    def test_draft_guard(self):
        base = dict(version=1, name='base', source='CODE', published=True, deployed=True, columns=[],
                    maxRows=1, maxDocuments=1, partialAllowed=False)
        item = dict(version=2, configVersion=3, source='UI', deployed=False, enabled=False, published=False)
        original = dict(versions=[base], publishedVersion=1)
        state = dict(original)
        calls = []

        def api(path, body=None, method='GET'):
            if path == '/auth/me':
                return {'username': 'admin', 'permissions': ['*']}
            if method == 'POST':
                state.update(versions=[base, dict(item, name=body['name'])])
            elif method == 'DELETE':
                calls.append(path)
                state.update(original)
            return dict(state)

        uat.draft(api, 'test')
        self.assertEqual([uat.CONFIG + '/template-versions/2?expectedConfigVersion=3'], calls)
        item.update(deployed=True)
        with self.assertRaisesRegex(RuntimeError, 'DRAFT_OWNER'):
            uat.draft(api, 'test')
        self.assertEqual(1, len(calls))

    def test_audit_teardown_rejects_unowned_role(self):
        role = dict(roleCode='UAT_G95_AUDIT', roleName='audit', sortOrder=5,
                    statusCode='ENABLED', description='G95 only')

        def api(path, body=None, method='GET'):
            if path == '/auth/me':
                return {'username': 'admin'}
            if path == uat.GRANTS:
                return {'options': []}
            if path.endswith('responsibilities'):
                return []
            if path.startswith('/system/menu/role/'):
                return [1, 200, 201, 8207, 8211]
            if method == 'PUT':
                role.update(body)
            return role

        with self.assertRaisesRegex(RuntimeError, 'ROLE_OWNER'):
            uat.disable_audit(api, 'other', '8')
        self.assertEqual('ENABLED', role['statusCode'])
        uat.disable_audit(api, 'G95', '8')
        self.assertEqual('DISABLED', role['statusCode'])

    def test_samples(self):
        import openpyxl
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            book = openpyxl.Workbook()
            book.active.title = '数据'
            book.active.append('documentKey externalDocumentId batchName journalName lineKey enteredDr enteredCr controlTotal'.split())
            for i in range(3):
                book.active.append(['fixture'])
            book.save(root / 'source.xlsx')
            uat.samples(root / 'source.xlsx', root / 'files', 'test')
            before, after = [openpyxl.load_workbook(root / 'files' / name).active
                             for name in ('invalid.xlsx', 'revision.xlsx')]
            self.assertEqual(before['A3'].value, after['A4'].value)
            self.assertEqual((9, 10), (before['G4'].value, after['G4'].value))


class DependencyProbeTests(unittest.TestCase):
    def test_invalid_package_missing_grant_and_synonym_fail_closed(self):
        from unittest.mock import patch
        healthy = 'APP_OK=1\nEBS_OK=1\nDEPENDENCY_VALID_COUNT=6\nDEPENDENCY_GRANTS=1\nDEPENDENCY_SYNONYMS=1\n'
        with patch.object(local_uat, 'dependency', return_value='fixture'), patch.object(local_uat.subprocess, 'run') as run:
            run.return_value.stdout = healthy
            local_uat.probe({}, 'ar-apply')
            for key in ('VALID_COUNT', 'GRANTS', 'SYNONYMS'):
                run.return_value.stdout = healthy.replace('DEPENDENCY_' + key, 'ABSENT')
                with self.assertRaises(SystemExit):
                    local_uat.probe({}, 'ar-apply')
