package local.workspace;

import java.util.*;
import java.util.regex.Pattern;

final class PassageRetrieval {
    private static final Pattern WORDS = Pattern.compile("[\\p{IsHan}]+|[\\p{L}\\p{N}&&[^\\p{IsHan}]]+");
    private static final int WINDOW = 1000;
    private record Match(Excerpt excerpt, int relevance, int contextScore) {}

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

    record Excerpt(int position, int offset, String heading, String text) {}

    static List<Excerpt> find(String question, String context, List<Manuals.Passage> passages) {
        Set<String> requested = terms(question);
        if (question.contains("多久") || question.contains("多长时间")) requested.add("间隔");
        Set<String> history = terms(context);
        List<Match> matches = new ArrayList<>();
        var headings = new TreeMap<Integer, String>();
        for (var passage : passages) {
            int start = 0;
            String text = passage.text();
            var document = ManualMarkdown.PARSER.parse(text);
            for (var node = document.getFirstChild(); node != null; node = node.getNext()) {
                if (node instanceof org.commonmark.node.Heading title) {
                    int next = title.getSourceSpans().get(0).getInputIndex();
                    collect(matches, passage.position(), start, text.substring(start, next), headings, requested, history);
                    start = next;
                    headings.tailMap(title.getLevel()).clear();
                    String name = ManualMarkdown.TEXT.render(title).strip();
                    headings.put(title.getLevel(), name.substring(0, Math.min(name.length(), 120)));
                }
            }
            collect(matches, passage.position(), start, text.substring(start), headings, requested, history);
        }
        return matches.stream().sorted(Comparator.comparingInt(Match::relevance)
                .thenComparingInt(Match::contextScore).reversed()).limit(6).map(Match::excerpt).toList();
    }

    private static void collect(List<Match> matches, int position, int start, String block,
                                SortedMap<Integer, String> headings, Set<String> requested, Set<String> history) {
        String heading = String.join(" / ", headings.values());
        int headingScore = score(heading, requested);
        int headingContext = score(heading, history);
        for (int offset = 0; offset < block.length(); offset += WINDOW - 100) {
            int end = Math.min(offset + WINDOW, block.length());
            String text = block.substring(offset, end);
            int relevance = 2 * score(text, requested) + headingScore;
            int contextScore = score(text, history) + headingContext;
            if (relevance > 0 || contextScore > 0) {
                matches.add(new Match(new Excerpt(position, start + offset, heading, text), relevance, contextScore));
            }
            if (end == block.length()) break;
        }
    }

    private static int score(String text, Set<String> terms) {
        String lower = text.toLowerCase(Locale.ROOT);
        return (int) terms.stream().filter(lower::contains).count();
    }
}
