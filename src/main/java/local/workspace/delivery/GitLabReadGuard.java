package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.MethodParameter;
import org.springframework.http.*;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.server.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.context.request.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyAdvice;

// A report, cached answer or expanded citation may span many GitLab requests.
// Discard the entire response if the viewer changed bindings during that time.
@RestControllerAdvice(assignableTypes={ProjectQuestions.class,ProjectSearch.class,DeliveryTasks.class,ProjectRepositories.class,WorkbenchSummary.class,WorkbenchReport.class,ProjectOverview.class,ProjectHistoryLinks.class})
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLabReadGuard implements ResponseBodyAdvice<Object> {
    private static final String KEY=GitLabReadGuard.class.getName();
    private static final String USED=KEY+".used";
    private final PersonalAuthorization personal;
    static void receivedPersonalData() {
        var request=RequestContextHolder.getRequestAttributes();
        if(request!=null) request.setAttribute(USED,true,RequestAttributes.SCOPE_REQUEST);
    }

    GitLabReadGuard(PersonalAuthorization personal) {this.personal=personal;}

    @ModelAttribute
    void capture(HttpServletRequest request) {
        String account=Accounts.current(request);
        String expected=request.getHeader("X-Session-Generation");
        if(expected!=null && !expected.equals(request.getSession(false).getAttribute("generation")))
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        request.setAttribute(KEY,personal.revision(account));
    }
    @Override public boolean supports(MethodParameter method,Class<? extends HttpMessageConverter<?>> converter) {
        return true;
    }
    @Override public Object beforeBodyWrite(Object body,MethodParameter method,MediaType type,
            Class<? extends HttpMessageConverter<?>> converter,ServerHttpRequest input,ServerHttpResponse output) {
        var request=((ServletServerHttpRequest)input).getServletRequest();
        requireCurrent(request,personal,Accounts.current(request));
        output.getHeaders().setCacheControl(CacheControl.noStore());
        return body;
    }

    // Serialize sensitive writes with replacement or revocation of the personal binding.
    static void lockAndRequireCurrent(HttpServletRequest request,PersonalAuthorization personal,String account) {
        personal.lockRevision(account);
        requireCurrent(request,personal,account);
    }

    // Writes must reject stale credentials before committing, even if the response is discarded.
    static void requireCurrent(HttpServletRequest request,PersonalAuthorization personal,String account) {
        if(!Accounts.current(request).equals(account)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        if(request.getAttribute(KEY) instanceof Long initial) {
            var current=personal.readVersion(account);
            // When the very first GitLab read fails, the local-only answer remains safe.
            if(initial!=current.revision() || current.expired() && request.getAttribute(USED)!=null)
                throw new ResponseStatusException(HttpStatus.CONFLICT);
        }
    }
}
