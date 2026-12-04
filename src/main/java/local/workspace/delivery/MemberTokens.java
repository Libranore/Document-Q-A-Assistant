package local.workspace.delivery;

import java.security.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class MemberTokens {
    private final byte[] key;
    private final SecureRandom random=new SecureRandom();
    MemberTokens(@Value("${delivery.token-key:}") String secret) {
        key=Base64.getDecoder().decode(secret);
        if(key.length!=0 && key.length!=32) throw new IllegalArgumentException("DELIVERY_TOKEN_KEY requires 32 bytes");
    }
    String seal(String scope,String token) {
        byte[] nonce=new byte[12]; random.nextBytes(nonce);
        var enc=Base64.getEncoder();
        return enc.encodeToString(nonce)+"."+enc.encodeToString(crypt(Cipher.ENCRYPT_MODE,scope,nonce,token.getBytes(StandardCharsets.UTF_8)));
    }
    String open(String scope,String value) {
        var parts=value.split("\\."); var dec=Base64.getDecoder();
        return new String(crypt(Cipher.DECRYPT_MODE,scope,dec.decode(parts[0]),dec.decode(parts[1])),StandardCharsets.UTF_8);
    }
    private byte[] crypt(int mode,String scope,byte[] nonce,byte[] input) {
        if(key.length==0) throw new ResponseStatusException(SERVICE_UNAVAILABLE,"请配置 DELIVERY_TOKEN_KEY");
        try {
            var cipher=Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(mode,new SecretKeySpec(key,"AES"),new GCMParameterSpec(128,nonce));
            cipher.updateAAD(scope.getBytes(StandardCharsets.UTF_8));
            return cipher.doFinal(input);
        } catch(GeneralSecurityException e) {throw new IllegalStateException("无法读取本人连接凭据");}
    }
}
