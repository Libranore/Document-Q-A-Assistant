package local.workspace;

import java.util.ArrayList;
import java.util.List;
import java.util.TreeMap;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import org.commonmark.node.*;
import org.commonmark.parser.IncludeSourceSpans;
import org.commonmark.parser.Parser;
import org.commonmark.renderer.text.TextContentRenderer;

final class ManualMarkdown {
    static final Parser PARSER = Parser.builder().includeSourceSpans(IncludeSourceSpans.BLOCKS).build();
    static final TextContentRenderer TEXT = TextContentRenderer.builder().build();

    // Keep the first workspace's paragraph delimiter and strip rules so its saved positions stay valid.
    private static final Pattern PASSAGE = Pattern.compile("(.*?)(?:\\R\\s*\\R|\\z)", Pattern.DOTALL);

    record IndexedPassage(int start, String text) {
        int end() { return start + text.length(); }
    }

    record Section(int start, String title) {}

    static List<Section> sections(String source) {
        var sections = new ArrayList<Section>();
        var titles = new TreeMap<Integer, String>();
        for (var node = PARSER.parse(source).getFirstChild(); node != null; node = node.getNext()) {
            if (node instanceof Heading heading) {
                titles.tailMap(heading.getLevel()).clear();
                titles.put(heading.getLevel(), TEXT.render(heading).strip());
                sections.add(new Section(heading.getSourceSpans().get(0).getInputIndex(), String.join(" / ", titles.values())));
            }
        }
        return sections;
    }

    static Stream<IndexedPassage> indexedPassages(String source) {
        var matches = PASSAGE.matcher(source).region(source.startsWith("\uFEFF") ? 1 : 0, source.length());
        return matches.results().map(match -> {
            String block = match.group(1);
            String body = block.stripLeading();
            int start = match.end(1) - body.length();
            return new IndexedPassage(start, body.stripTrailing());
        }).filter(passage -> hasVisibleText(passage.text()));
    }

    private static boolean hasVisibleText(String text) {
        return text.codePoints().anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c));
    }

    static boolean hasBody(Node node) {
        if (node instanceof Heading) return false;
        String literal = null;
        if (node instanceof Text text) literal = text.getLiteral();
        else if (node instanceof Code code) literal = code.getLiteral();
        else if (node instanceof FencedCodeBlock code) literal = code.getLiteral();
        else if (node instanceof IndentedCodeBlock code) literal = code.getLiteral();
        else if (node instanceof HtmlBlock html) literal = visibleHtml(html.getLiteral());
        else if (node instanceof HtmlInline html) literal = visibleHtml(html.getLiteral());
        if (literal != null) return hasVisibleText(literal);
        for (Node child = node.getFirstChild(); child != null; child = child.getNext()) {
            if (hasBody(child)) return true;
        }
        return false;
    }

    private static String visibleHtml(String html) {
        return html.replaceAll("(?s)<!--.*?(?:-->|$)", "");
    }
}
