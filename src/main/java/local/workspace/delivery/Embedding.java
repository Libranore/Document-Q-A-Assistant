package local.workspace.delivery;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.*;
import java.util.*;

/** An embedding space is identified by the actual weights, including their dimension. */
interface Embedding {
    String space();
    Optional<String> vector(String input);

    // This adapter never sends a question or source to a model service.
    static Embedding local(Path file) throws IOException {
        try {
            var digest=MessageDigest.getInstance("SHA-256");
            if(Files.size(file)>256L*1024*1024) throw new IOException("词向量文件过大");
            try(var reader=new BufferedReader(new InputStreamReader(
                    new DigestInputStream(Files.newInputStream(file),digest),StandardCharsets.UTF_8))) {
                var header=reader.readLine().strip().split("\\s+");
                int count=Integer.parseInt(header[0]), dimension=Integer.parseInt(header[1]);
                if(header.length!=2 || count<1 || dimension<1 || dimension>4096)
                    throw new IOException("词向量维度或数量无效");
                var words=new HashMap<String,float[]>();
                int longest=0;
                for(String line;(line=reader.readLine())!=null;) {
                    var fields=line.strip().split("\\s+");
                    String word=fields[0].toLowerCase(Locale.ROOT);
                    if(word.isBlank() || word.length()>64 || fields.length!=dimension+1)
                        throw new IOException("词向量行无效");
                    float[] vector=new float[dimension];
                    double norm=0;
                    for(int i=0;i<dimension;i++) {
                        double n=Float.parseFloat(fields[i+1]);
                        norm+=n*n;
                        vector[i]=(float)n;
                    }
                    if(!Double.isFinite(norm) || norm==0 || words.putIfAbsent(word,vector)!=null)
                        throw new IOException("词向量无效或重复");
                    for(int i=0;i<dimension;i++) vector[i]/=Math.sqrt(norm);
                    longest=Math.max(longest,word.length());
                }
                if(words.size()!=count) throw new IOException("词向量数量不符");
                return new WordVectors(HexFormat.of().formatHex(digest.digest())+"-"+dimension,dimension,longest,words);
            }
        } catch(NoSuchAlgorithmException e) {throw new IllegalStateException(e);}
    }
}

record WordVectors(String space,int dimension,int longest,Map<String,float[]> words) implements Embedding {
    public Optional<String> vector(String input) {
        String text=input.toLowerCase(Locale.ROOT);
        float[] sum=new float[dimension];
        for(int i=0;i<text.length();) {
            int end=Math.min(i+longest,text.length());
            float[] vector=null;
            while(end>i && (vector=words.get(text.substring(i,end)))==null) end--;
            if(vector==null) {i++;continue;}
            for(int d=0;d<dimension;d++) sum[d]+=vector[d];
            i=end;
        }
        for(float n:sum) if(n!=0) return Optional.of(Arrays.toString(sum));
        return Optional.empty();
    }
}
