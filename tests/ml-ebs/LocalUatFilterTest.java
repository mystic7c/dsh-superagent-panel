package panel.uat;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import static org.junit.jupiter.api.Assertions.assertEquals;

class LocalUatFilterTest {
    @Test
    void permitsSessionAndReadsOnly() throws Exception {
        check("GET", "/ar/receipts", 200);
        check("POST", "/auth/cas/login", 200);
        check("POST", "/ar/receipts", 403);
        check("PUT", "/auth/password", 403);
        check("DELETE", "/ar/receipts/1", 403);
    }

    private void check(String method, String path, int status) throws Exception {
        var request = new MockHttpServletRequest(method, "/api" + path);
        request.setContextPath("/api");
        var response = new MockHttpServletResponse();
        new LocalUatFilter().doFilter(request, response, new MockFilterChain());
        assertEquals(status, response.getStatus());
    }
}
