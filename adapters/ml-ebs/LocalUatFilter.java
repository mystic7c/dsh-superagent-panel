package panel.uat;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.nio.charset.StandardCharsets;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.springframework.web.util.ContentCachingResponseWrapper;
import com.fasterxml.jackson.databind.ObjectMapper;

/** 写授权限定业务路径和本实例记录。数据库访问另由连接守卫检查。 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class LocalUatFilter extends OncePerRequestFilter {
    private static final Set<String> SESSION = Set.of("/auth/cas/login", "/auth/login", "/auth/logout", "/auth/refresh");

    private final Set<String> created = ConcurrentHashMap.newKeySet();
    private final String namespace = UUID.randomUUID().toString();

    static boolean permits(String access, String ids, String method, String path) {
        String root = switch (access) {
            case "receipts", "invoices" -> "/ar/" + access;
            case "import" -> "/imports/batches";
            default -> "";
        };
        if (root.isEmpty()) return false;
        if (path.equals(root)) return method.equals("POST");
        for (String id : ids.split(",")) {
            if (!id.matches("[1-9][0-9]{0,18}")) continue;
            String item = root + "/" + id;
            if (access.equals("import")) {
                if (method.equals("POST") && path.matches(item + "/(validations|cancellations|revisions)")) return true;
            } else if ((Set.of("PUT", "DELETE").contains(method) && path.equals(item))
                    || (method.equals("POST") && path.matches(item + "/(submit|approve|reject)"))) return true;
        }
        return false;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String method = request.getMethod();
        String path = request.getRequestURI().substring(request.getContextPath().length());
        if (Set.of("GET", "HEAD", "OPTIONS").contains(method) || ("POST".equals(method) && SESSION.contains(path))) {
            chain.doFilter(request, response);
            return;
        }
        String access = System.getenv().getOrDefault("PANEL_ACCESS", "read");
        String ids = System.getenv().getOrDefault("PANEL_TEST_IDS", "") + "," + String.join(",", created);
        if (!permits(access, ids, method, path)) {
            response.setStatus(HttpServletResponse.SC_FORBIDDEN);
            return;
        }
        if (!permits(access, "", method, path) && !path.endsWith("/revisions")) {
            chain.doFilter(request, response);
            return;
        }
        // Scope idempotency to this JVM so replay cannot grant access to a prior run's records.
        String key = request.getHeader("Idempotency-Key");
        if (key == null || key.isBlank()) {
            response.setStatus(HttpServletResponse.SC_BAD_REQUEST);
            return;
        }
        String scoped = UUID.nameUUIDFromBytes((namespace + key).getBytes(StandardCharsets.UTF_8)).toString();
        var wrapped = new HttpServletRequestWrapper(request) {
            public String getHeader(String name) {
                return name.equalsIgnoreCase("Idempotency-Key") ? scoped : super.getHeader(name);
            }
            public java.util.Enumeration<String> getHeaders(String name) {
                return name.equalsIgnoreCase("Idempotency-Key") ? java.util.Collections.enumeration(Set.of(scoped)) : super.getHeaders(name);
            }
        };
        var result = new ContentCachingResponseWrapper(response);
        chain.doFilter(wrapped, result);
        try {
            if (result.getStatus() >= 200 && result.getStatus() < 300) {
                String field = access.equals("import") ? "batchId" : access.equals("invoices") ? "trxId" : "id";
                var body = new ObjectMapper().readTree(result.getContentAsByteArray());
                String id = body == null ? "" : body.path("data").path(field).asText();
                if (id.matches("[1-9][0-9]{0,18}")) created.add(id);
            }
        } finally {
            result.copyBodyToResponse();
        }
    }
}
