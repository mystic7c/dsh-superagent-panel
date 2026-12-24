import java.sql.*;
import java.util.Properties;

/** Only fixed aggregate queries. Connection secrets are inherited, never passed as arguments. */
class Probe {
    static void check(String prefix, String sql, String label) throws Exception {
        String key = "EBS_" + prefix + "_DB_";
        String url = "jdbc:oracle:thin:@//" + System.getenv(key + "HOST") + ":" +
            System.getenv(key + "PORT") + "/" + System.getenv(key + "SERVICE");
        Properties props = new Properties();
        props.setProperty("user", System.getenv(key + "USERNAME"));
        props.setProperty("password", System.getenv(key + "PASSWORD"));
        props.setProperty("oracle.net.CONNECT_TIMEOUT","5000");
        props.setProperty("oracle.jdbc.ReadTimeout","10000");
        try (var c=DriverManager.getConnection(url,props)) {
            c.setAutoCommit(false);
            try (var s=c.createStatement()) {
                s.setQueryTimeout(10);
                s.execute("SET TRANSACTION READ ONLY");
                try (var rows=s.executeQuery(sql)) {
                    if (!rows.next()) throw new SQLException();
                    for(int i=1;i<=rows.getMetaData().getColumnCount();i++)
                        System.out.println(label+"_"+rows.getMetaData().getColumnLabel(i)+"="+rows.getLong(i));
                }
            } finally { c.rollback(); }
        }
    }
    public static void main(String[] args) {
        try {
            check("READ","SELECT 1 AS ok FROM dual","EBS");
            check("APP","SELECT 1 AS ok FROM dual","APP");
            if ("business".equals(System.getenv("PANEL_ACCESS")))
                check("WRITE","SELECT 1 AS ok FROM dual","WRITE");
            if (args.length==1 && args[0].equals("receipts")) {
                check("APP","SELECT count(*) AS total,count(distinct org_id) AS ous,"+
                  "count(distinct trunc(receipt_date)) AS dates,count(distinct workflow_status_code) AS statuses,"+
                  "count(ebs_cash_receipt_id) AS linked FROM ml_ar_receipt_header WHERE delete_flag='N'", "RECEIPTS");
            }
        } catch(Exception e) { System.err.println("EBS_PREFLIGHT_DATABASE"); System.exit(1); }
    }
}
