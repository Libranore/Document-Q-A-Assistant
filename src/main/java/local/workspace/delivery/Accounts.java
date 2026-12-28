package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.security.*;
import java.util.*;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
public class Accounts {
    private final DeliveryDatabase data;
    private static final SecureRandom RANDOM = new SecureRandom();
    private final LegacyImport migration;
    Accounts(DeliveryDatabase data,LegacyImport migration) { this.data = data; this.migration=migration; }
    record Credentials(String account, String password) {}
    record Identity(String account) {}

    public static String current(HttpServletRequest request) {
        var session = request.getSession(false);
        if (session == null || !(session.getAttribute("account") instanceof String account))
            throw new ResponseStatusException(UNAUTHORIZED);
        return account;
    }
    private static byte[] hash(String password, byte[] salt) {
        var spec = new PBEKeySpec(password.toCharArray(), salt, 600000, 256);
        try { return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded(); }
        catch (GeneralSecurityException e) { throw new IllegalStateException(e); }
        finally { spec.clearPassword(); }
    }
    private Identity enter(String account, HttpServletRequest request) {
        if (request.getSession(false) != null) request.getSession().invalidate();
        request.getSession().setAttribute("account", account);
        return new Identity(account);
    }
    @PostMapping(value="/api/accounts", consumes="application/json")
    Identity register(@RequestBody Credentials input, HttpServletRequest request) {
        if (input.account == null || !input.account.matches("[\\p{L}0-9_.-]{2,64}") || input.password == null ||
            input.password.length() < 8 || input.password.length() > 256) throw new ResponseStatusException(BAD_REQUEST);
        byte[] salt = new byte[16]; RANDOM.nextBytes(salt);
        var encode = Base64.getEncoder();
        String encoded=encode.encodeToString(hash(input.password, salt));
        try { data.tx.executeWithoutResult(tx->{
            data.db.update("insert into delivery_account(account,salt,password_hash) values (?,?,?)", input.account, encode.encodeToString(salt),
            encoded);
            migration.claim(input.account);
        }); }
        catch (DuplicateKeyException e) { throw new ResponseStatusException(CONFLICT); }
        return enter(input.account, request);
    }
    @PostMapping(value="/api/account-session", consumes="application/json")
    Identity login(@RequestBody Credentials input, HttpServletRequest request) {
        if (input.password == null || input.password.length() > 256) throw new ResponseStatusException(UNAUTHORIZED);
        var matches = data.db.query("select salt,password_hash from delivery_account where account=?", (r,i) -> {
            var decode = Base64.getDecoder();
            return MessageDigest.isEqual(decode.decode(r.getString(2)), hash(input.password, decode.decode(r.getString(1))));
        }, input.account);
        if (!matches.contains(true)) throw new ResponseStatusException(UNAUTHORIZED);
        return enter(input.account, request);
    }
    @GetMapping("/api/account-session") Identity identity(HttpServletRequest request) { return new Identity(current(request)); }
    @DeleteMapping("/api/account-session") void logout(HttpServletRequest request) {
        if (request.getSession(false) != null) request.getSession().invalidate();
    }
}
