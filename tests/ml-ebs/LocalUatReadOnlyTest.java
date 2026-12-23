package panel.uat;

import com.mininglamp.ebs.adapter.ar.lov.EbsArLovMapper;
import com.mininglamp.ebs.adapter.ar.receipt.EbsArReceiptMapper;
import org.apache.ibatis.session.Configuration;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.*;

class LocalUatReadOnlyTest {
    @Test
    void confinesReadsUntilRollback() throws Exception {
        DataSource source = mock(DataSource.class);
        Map<String, DataSource> pools = new HashMap<>(Map.of("ebs-read", source, "ebs-write", source, "ebs-sys", source));
        LocalUatReadOnly.install(pools);
        assertThrows(SQLException.class, () -> pools.get("ebs-write").getConnection());
        assertThrows(SQLException.class, () -> pools.get("ebs-sys").getConnection());
        assertThrows(SQLException.class, () -> pools.get("ebs-read").getConnection("user", "pass"));
        verifyNoInteractions(source);
        Connection raw = mock(Connection.class);
        Statement start = mock(Statement.class);
        PreparedStatement query = mock(PreparedStatement.class);
        ResultSet rows = mock(ResultSet.class);
        when(source.getConnection()).thenReturn(raw);
        when(raw.createStatement()).thenReturn(start);
        when(raw.prepareStatement(anyString())).thenReturn(query);
        when(query.executeQuery()).thenReturn(rows);
        Configuration cfg = new Configuration();
        cfg.addMapper(EbsArReceiptMapper.class);
        String sql = cfg.getMappedStatement(EbsArReceiptMapper.class.getName() + ".selectStatusByIds")
                .getBoundSql(Map.of("cashReceiptIds", List.of(1, 2, 3), "orgIds", List.of(4, 5), "maxRows", 3)).getSql();
        try (var c = pools.get("ebs-read").getConnection()) {
            verify(raw).setAutoCommit(false);
            verify(start).execute("SET TRANSACTION READ ONLY");
            assertThrows(SQLException.class, c::createStatement);
            assertThrows(SQLException.class, () -> c.prepareCall("call p()"));
            assertThrows(SQLException.class, () -> c.unwrap(Connection.class));
            assertThrows(SQLException.class, () -> c.setAutoCommit(true));
            c.commit();
            verify(raw, never()).commit();
            for (String bad : List.of("UPDATE t SET x=1", "SELECT f() FROM DUAL", sql + " FOR UPDATE", sql + ";DELETE FROM t")) {
                assertThrows(SQLException.class, () -> c.prepareStatement(bad));
            }
            try (var ps = c.prepareStatement(sql); var rs = ps.executeQuery()) {
                rs.next();
                assertThrows(SQLException.class, rs::getStatement);
                assertThrows(SQLException.class, ps::getConnection);
                assertThrows(SQLException.class, ps::addBatch);
                assertThrows(SQLException.class, () -> ps.execute("DROP TABLE t"));
            }
            c.commit();
            verify(raw, never()).commit();
            verify(raw, never()).rollback();
            verify(raw, times(1)).prepareStatement(sql);
            cfg.addMapper(EbsArLovMapper.class);
            var units = cfg.getMappedStatement(EbsArLovMapper.class.getName() + ".selectOperatingUnits");
            String noLedger = units.getBoundSql(Map.of("maxRows", 10)).getSql();
            assertThrows(SQLException.class, () -> c.prepareStatement(noLedger));
            String byLedger = units.getBoundSql(Map.of("ledgerId", 1L, "maxRows", 10)).getSql();
            c.prepareStatement(byLedger).close();
            verify(raw).prepareStatement(byLedger);
        }
        verify(raw).rollback();
        verify(raw).close();
        when(start.execute(anyString())).thenThrow(new SQLException());
        assertThrows(SQLException.class, () -> pools.get("ebs-read").getConnection());
        verify(raw, times(2)).close();
    }
}
