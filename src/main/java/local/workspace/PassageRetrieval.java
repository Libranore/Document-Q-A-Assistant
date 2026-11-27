package local.workspace;

import java.util.*;
import java.util.regex.Pattern;

final class PassageRetrieval {
    private static final Pattern WORDS = Pattern.compile("[\\p{IsHan}]+|[\\p{L}\\p{N}&&[^\\p{IsHan}]]+");
    private static final int WINDOW = 1000;
    private record Match(Excerpt excerpt, int score) {}

    // Chinese bigrams match phrases inside natural-language questions without a dictionary.
    private static Set<String> terms(String question) {
        Set<String> terms = new HashSet<>();
        var words = WORDS.matcher(question.toLowerCase(Locale.ROOT));
        while (words.find()) {
            String word = words.group();
            var chars = word.codePoints().toArray();
            if (Character.UnicodeScript.of(chars[0]) == Character.UnicodeScript.HAN && chars.length > 1) {
                for (int i = 1; i < chars.length; i++) terms.add(new String(chars, i - 1, 2));
            } else {
                terms.add(word);
            }
        }
        return terms;
    }

    record Excerpt(int position, String heading, String text) {}

    static List<Excerpt> find(String question, List<Manuals.Passage> passages) {
        Set<String> terms = terms(question);
        List<Match> matches = new ArrayList<>();
        String heading = "";
        for (var passage : passages) {
            String body = passage.text();
            if (body.startsWith("#")) {
                heading = body.substring(0, Math.min(200, body.length())).lines().findFirst().orElse("");
            }
            int headingScore = score(heading, terms);
            for (int offset = 0; offset < body.length(); offset += WINDOW - 100) {
                int end = Math.min(offset + WINDOW, body.length());
                String text = body.substring(offset, end);
                int rank = 2 * score(text, terms) + headingScore;
                if (rank > 0) matches.add(new Match(new Excerpt(passage.position(), heading, text), rank));
                if (end == body.length()) break;
            }
        }
        return matches.stream().sorted(Comparator.comparingInt(Match::score).reversed()).limit(6)
                .map(Match::excerpt).toList();
    }

    private static int score(String text, Set<String> terms) {
        String lower = text.toLowerCase(Locale.ROOT);
        return (int) terms.stream().filter(lower::contains).count();
    }
}
