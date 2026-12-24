package panel.uat;

import org.springframework.jdbc.datasource.AbstractDataSource;

import javax.sql.DataSource;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 仅限共享凭据本地验收。事务与 SQL 白名单并用，避免 DDL、存储过程及带副作用的 SELECT。 */
final class LocalUatReadOnly extends AbstractDataSource implements AutoCloseable {
    private static final Set<String> QUERIES = queries();
    private final DataSource pool;
    private final boolean readable;

    private LocalUatReadOnly(DataSource pool, boolean readable) {
        this.pool = pool;
        this.readable = readable;
    }

    static void install(Map<String, DataSource> pools) {
        for (String key : List.of("ebs-read", "ebs-write", "ebs-sys")) {
            if (!pools.containsKey(key)) {
                throw new IllegalStateException("Missing UAT pool " + key);
            }
            pools.put(key, new LocalUatReadOnly(pools.get(key), key.equals("ebs-read")));
        }
    }

    // 只折叠绑定参数列表，保留常量、标识符和谓词。无任意 SQL 入口。
    private static boolean permitted(String sql) {
        if (QUERIES.contains(shape(sql))) return true;
        // Only the separate restricted reader can service the import lookup catalog.
        return "true".equals(System.getenv("PANEL_RESTRICTED_READER"))
                && shape(sql).matches("(?i)SELECT [^;]+")
                && !shape(sql).matches("(?i).*(--|/[*]|FOR UPDATE|NEXTVAL|@).*");
    }

    private static String shape(String sql) {
        return sql.strip().replaceAll("\\s+", " ").replaceAll("\\( *\\?(?: *, *\\?)*+ *\\)", "(?)");
    }

    private static Set<String> queries() {
        return Set.of(
                "SELECT * FROM ( SELECT TO_CHAR(hr.organization_id) AS value, hr.name AS label, gsob.name AS description FROM hr_operating_units hr, gl_sets_of_books gsob, financials_system_params_all fsp WHERE hr.set_of_books_id = gsob.set_of_books_id AND hr.organization_id = fsp.org_id AND hr.set_of_books_id = ? AND UPPER(hr.name) LIKE ? ORDER BY UPPER(hr.name)) WHERE ROWNUM <= ?",
                "SELECT * FROM ( SELECT TO_CHAR(hr.organization_id) AS value, hr.name AS label, gsob.name AS description FROM hr_operating_units hr, gl_sets_of_books gsob, financials_system_params_all fsp WHERE hr.set_of_books_id = gsob.set_of_books_id AND hr.organization_id = fsp.org_id AND hr.set_of_books_id = ? AND hr.organization_id IN (?) AND UPPER(hr.name) LIKE ? ORDER BY UPPER(hr.name)) WHERE ROWNUM <= ?",
                "SELECT * FROM ( SELECT TO_CHAR(hr.organization_id) AS value, hr.name AS label, gsob.name AS description FROM hr_operating_units hr, gl_sets_of_books gsob, financials_system_params_all fsp WHERE hr.set_of_books_id = gsob.set_of_books_id AND hr.organization_id = fsp.org_id AND hr.set_of_books_id = ? AND hr.organization_id IN (?) ORDER BY UPPER(hr.name)) WHERE ROWNUM <= ?",
                "SELECT * FROM ( SELECT TO_CHAR(hr.organization_id) AS value, hr.name AS label, gsob.name AS description FROM hr_operating_units hr, gl_sets_of_books gsob, financials_system_params_all fsp WHERE hr.set_of_books_id = gsob.set_of_books_id AND hr.organization_id = fsp.org_id AND hr.set_of_books_id = ? ORDER BY UPPER(hr.name)) WHERE ROWNUM <= ?",
                "SELECT * FROM ( SELECT cr.cash_receipt_id AS cash_receipt_id, cr.receipt_number AS receipt_number, cr.status AS ebs_header_status, (SELECT h.status FROM ar_cash_receipt_history_all h WHERE h.cash_receipt_id = cr.cash_receipt_id AND h.current_record_flag = 'Y' AND ROWNUM = 1) AS ebs_receipt_status, CASE WHEN EXISTS (SELECT 1 FROM ar_cash_receipt_history_all h2 WHERE h2.cash_receipt_id = cr.cash_receipt_id AND h2.posting_control_id > 0) THEN 'Y' ELSE 'N' END AS posted_flag, TO_CHAR(cr.receipt_date, 'YYYY-MM-DD') AS receipt_date, cr.amount AS amount, cr.currency_code AS currency_code FROM ar_cash_receipts_all cr WHERE cr.cash_receipt_id IN (?) ) WHERE ROWNUM <= ?",
                "SELECT * FROM ( SELECT cr.cash_receipt_id AS cash_receipt_id, cr.receipt_number AS receipt_number, cr.status AS ebs_header_status, (SELECT h.status FROM ar_cash_receipt_history_all h WHERE h.cash_receipt_id = cr.cash_receipt_id AND h.current_record_flag = 'Y' AND ROWNUM = 1) AS ebs_receipt_status, CASE WHEN EXISTS (SELECT 1 FROM ar_cash_receipt_history_all h2 WHERE h2.cash_receipt_id = cr.cash_receipt_id AND h2.posting_control_id > 0) THEN 'Y' ELSE 'N' END AS posted_flag, TO_CHAR(cr.receipt_date, 'YYYY-MM-DD') AS receipt_date, cr.amount AS amount, cr.currency_code AS currency_code FROM ar_cash_receipts_all cr WHERE cr.cash_receipt_id IN (?) AND cr.org_id IN (?) ) WHERE ROWNUM <= ?",
                "SELECT 1 FROM DUAL",
                "SELECT application_id FROM fnd_responsibility WHERE responsibility_id = ? AND ROWNUM = 1",
                "SELECT user_id FROM fnd_user WHERE UPPER(user_name) = UPPER(?) AND ROWNUM = 1");
    }

    private static SQLException denied() {
        return new SQLException("EBS_UAT_READ_ONLY", "25006");
    }

    @Override
    public Connection getConnection(String username, String password) throws SQLException {
        throw denied();
    }

    @Override
    public Connection getConnection() throws SQLException {
        if (!readable) {
            throw denied();
        }
        Connection connection = pool.getConnection();
        try {
            connection.setAutoCommit(false);
            try (var statement = connection.createStatement()) {
                statement.execute("SET TRANSACTION READ ONLY");
            }
            return guard(Connection.class, connection);
        } catch (SQLException | RuntimeException ex) {
            connection.close();
            throw ex;
        }
    }

    private static <T> T guard(Class<T> type, T target) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type},
                (proxy, method, args) -> invoke(target, method, args)));
    }

    private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
        String name = method.getName();
        if (target instanceof Connection connection) {
            // SqlSessionTemplate forces commit after a non-transactional read. Keep the same
            // Oracle read-only transaction until close, never commit the underlying session.
            if (name.equals("commit") && args == null) {
                if (connection.isClosed()) {
                    throw denied();
                }
                return null;
            }
            if (name.equals("close")) {
                try (connection) {
                    if (!connection.isClosed()) {
                        connection.rollback();
                    }
                }
                return null;
            }
            if (name.equals("prepareStatement") && args.length == 1 && permitted((String) args[0])) {
                return guard(PreparedStatement.class, connection.prepareStatement((String) args[0]));
            }
            if (!Set.of("isClosed", "isReadOnly", "getAutoCommit", "getTransactionIsolation", "getWarnings",
                    "clearWarnings").contains(name)) {
                throw denied();
            }
        } else if (target instanceof PreparedStatement) {
            if (!(name.startsWith("set") || Set.of("clearParameters", "close", "isClosed", "getWarnings",
                    "clearWarnings", "getUpdateCount", "getMoreResults", "getResultSet", "getFetchSize",
                    "getQueryTimeout").contains(name) || (args == null && Set.of("execute", "executeQuery").contains(name)))) {
                throw denied();
            }
        } else if (!(name.startsWith("get") && !name.equals("getStatement"))
                && !Set.of("next", "close", "isClosed", "wasNull", "findColumn").contains(name)) {
            throw denied();
        }
        try {
            Object result = method.invoke(target, args);
            return result instanceof ResultSet rows ? guard(ResultSet.class, rows) : result;
        } catch (InvocationTargetException ex) {
            throw ex.getCause();
        }
    }

    @Override
    public void close() throws Exception {
        if (pool instanceof AutoCloseable resource) {
            resource.close();
        }
    }
}
