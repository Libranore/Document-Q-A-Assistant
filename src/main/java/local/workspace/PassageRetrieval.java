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

    private static final Pattern ATX = Pattern.compile("^ {0,3}(#{1,6})(?:[ \\t]+|$)([^\\r\\n]*)");
    record Excerpt(int position, int offset, String heading, String text) {}

    static List<Excerpt> find(String question, List<Manuals.Passage> passages) {
        Set<String> terms = terms(question);
        List<Match> matches = new ArrayList<>();
        var headings = new TreeMap<Integer, String>();
        for (var passage : passages) {
            int start = 0;
            for (String block : passage.text().split("(?m)(?=^ {0,3}#{1,6}(?:[ \\t]+|$))")) {
                var title = ATX.matcher(block);
                if (title.find()) {
                    int level = title.group(1).length();
                    headings.tailMap(level).clear();
                    String name = title.group(2);
                    headings.put(level, name.substring(0, Math.min(name.length(), 120)));
                }
                String heading = String.join(" / ", headings.values());
                collect(matches, passage.position(), start, block, heading, terms);
                start += block.length();
            }
        }
        return matches.stream().sorted(Comparator.comparingInt(Match::score).reversed()).limit(6)
                .map(Match::excerpt).toList();
    }

    private static void collect(List<Match> matches, int position, int start, String block,
                                String heading, Set<String> terms) {
        int headingScore = score(heading, terms);
        for (int offset = 0; offset < block.length(); offset += WINDOW - 100) {
            int end = Math.min(offset + WINDOW, block.length());
            String text = block.substring(offset, end);
            int rank = 2 * score(text, terms) + headingScore;
            if (rank > 0) matches.add(new Match(new Excerpt(position, start + offset, heading, text), rank));
            if (end == block.length()) break;
        }
    }

    private static int score(String text, Set<String> terms) {
        String lower = text.toLowerCase(Locale.ROOT);
        return (int) terms.stream().filter(lower::contains).count();
    }
}
