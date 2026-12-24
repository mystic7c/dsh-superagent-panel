package panel.uat;

import org.springframework.jdbc.datasource.AbstractDataSource;

import javax.sql.DataSource;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.Statement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 本地验收仅接收项目查询，Oracle 只读事务独立限制写入。 */
final class LocalUatReadOnly extends AbstractDataSource implements AutoCloseable {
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

    // No exact SQL catalog. Strip literals and comments before checking the statement class.
    static boolean permitted(String sql) {
        if (sql == null || sql.isBlank()) return false;
        var tokens = new StringBuilder();
        for (int i = 0; i < sql.length(); i++) {
            char c = sql.charAt(i);
            if (c == 39 || c == '"') {
                if (i > 0 && c == 39 && "qQ".indexOf(sql.charAt(i - 1)) >= 0) return false;
                while (true) {
                    i = sql.indexOf(c, i + 1);
                    if (i < 0) return false;
                    if (i + 1 == sql.length() || sql.charAt(i + 1) != c) break;
                    i++;
                }
                tokens.append(" value ");
            } else if (sql.startsWith("/*", i)) {
                int end = sql.indexOf("*/", i + 2);
                if (end < 0) return false;
                i = end + 1;
                tokens.append(' ');
            } else if (sql.startsWith("--", i)) {
                while (i < sql.length() && sql.charAt(i) != 10 && sql.charAt(i) != 13) i++;
                tokens.append(' ');
            } else if (c == ';' || c == '@') {
                return false;
            } else tokens.append(c);
        }
        String text = tokens.toString().strip().toUpperCase(java.util.Locale.ROOT);
        return text.matches("(?s)^(SELECT|WITH)\\b.*") && text.contains("SELECT")
                && !UNSAFE.matcher(text).find();
    }

    private static final java.util.regex.Pattern UNSAFE = java.util.regex.Pattern.compile(
            "\\b(INSERT|UPDATE|DELETE|MERGE|ALTER|DROP|CREATE|TRUNCATE|EXECUTE|CALL|BEGIN|DECLARE|"
            + "FUNCTION|PROCEDURE|INTO|NEXTVAL|COMMIT|ROLLBACK|LOCK|DBMS_\\w+|UTL_\\w+)\\b");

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
            if (name.equals("createStatement") && args == null) {
                return guard(Statement.class, connection.createStatement());
            }
            if (name.equals("prepareStatement") && args.length == 1 && permitted((String) args[0])) {
                return guard(PreparedStatement.class, connection.prepareStatement((String) args[0]));
            }
            if (!Set.of("isClosed", "isReadOnly", "getAutoCommit", "getTransactionIsolation", "getWarnings",
                    "clearWarnings").contains(name)) {
                throw denied();
            }
        } else if (target instanceof Statement statement) {
            if (!(statement instanceof PreparedStatement) && name.equals("executeQuery") && args.length == 1
                    && permitted((String) args[0])) {
                return guard(ResultSet.class, statement.executeQuery((String) args[0]));
            }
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
