package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.MethodParameter;
import org.springframework.http.*;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.server.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyAdvice;

// A report, cached answer or expanded citation may span many GitLab requests.
// Discard the entire response if the viewer changed bindings during that time.
@RestControllerAdvice(assignableTypes={ProjectQuestions.class,ProjectSearch.class,DeliveryTasks.class,ProjectRepositories.class})
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLabReadGuard implements ResponseBodyAdvice<Object> {
    private static final String KEY=GitLabReadGuard.class.getName();
    private final PersonalAuthorization personal;

    GitLabReadGuard(PersonalAuthorization personal) {this.personal=personal;}

    @ModelAttribute
    void capture(HttpServletRequest request) {
        request.setAttribute(KEY,personal.revision(Accounts.current(request)));
    }
    @Override public boolean supports(MethodParameter method,Class<? extends HttpMessageConverter<?>> converter) {
        return true;
    }
    @Override public Object beforeBodyWrite(Object body,MethodParameter method,MediaType type,
            Class<? extends HttpMessageConverter<?>> converter,ServerHttpRequest input,ServerHttpResponse output) {
        var request=((ServletServerHttpRequest)input).getServletRequest();
        if(request.getAttribute(KEY) instanceof Long initial && initial!=personal.revision(Accounts.current(request)))
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        output.getHeaders().setCacheControl(CacheControl.noStore());
        return body;
    }
}
