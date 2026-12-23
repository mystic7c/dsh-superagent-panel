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

/** 共享查询凭据验收时，仅放行读取和登录会话管理。 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class LocalUatFilter extends OncePerRequestFilter {
    private static final Set<String> SESSION = Set.of("/auth/cas/login", "/auth/login", "/auth/logout", "/auth/refresh");

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String method = request.getMethod();
        String path = request.getRequestURI().substring(request.getContextPath().length());
        if (Set.of("GET", "HEAD", "OPTIONS").contains(method) || ("POST".equals(method) && SESSION.contains(path))) {
            chain.doFilter(request, response);
        } else {
            response.setStatus(HttpServletResponse.SC_FORBIDDEN);
        }
    }
}
