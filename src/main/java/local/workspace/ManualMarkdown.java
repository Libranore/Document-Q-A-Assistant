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

public final class ManualMarkdown {
    static final Parser PARSER = Parser.builder().includeSourceSpans(IncludeSourceSpans.BLOCKS).build();
    static final TextContentRenderer TEXT = TextContentRenderer.builder().build();

    // Keep the first workspace's paragraph delimiter and strip rules so its saved positions stay valid.
    private static final Pattern PASSAGE = Pattern.compile("(.*?)(?:\\R\\s*\\R|\\z)", Pattern.DOTALL);

    record IndexedPassage(int start, String text) {
        int end() { return start + text.length(); }
    }

    record Section(int start, int level, String title) {}

    static List<Section> sections(String source) {
        return sections(source, new TreeMap<>(), Integer.MAX_VALUE);
    }

    static List<Section> sections(String source, TreeMap<Integer, String> titles, int titleLimit) {
        var sections = new ArrayList<Section>();
        for (var node = PARSER.parse(source).getFirstChild(); node != null; node = node.getNext()) {
            if (node instanceof Heading heading) {
                int level = heading.getLevel();
                String title = TEXT.render(heading).strip();
                titles.tailMap(level).clear();
                titles.put(level, title.substring(0, Math.min(title.length(), titleLimit)));
                sections.add(new Section(heading.getSourceSpans().get(0).getInputIndex(), level, String.join(" / ", titles.values())));
            }
        }
        return sections;
    }

    public record EvidenceLine(int start,int end,String text,String heading) {}

    public static List<EvidenceLine> evidenceLines(String source) {
        var sectionStarts=new TreeMap<Integer,String>();
        for(var section:sections(source)) sectionStarts.put(section.start(),section.title());
        var result=new ArrayList<EvidenceLine>();
        var lines=Pattern.compile("[^\\r\\n]+").matcher(source);
        while(lines.find()) {
            String text=lines.group().strip();
            if(text.isEmpty() || sectionStarts.containsKey(lines.start())) continue;
            int start=lines.start()+lines.group().indexOf(text);
            var section=sectionStarts.floorEntry(start);
            result.add(new EvidenceLine(start,start+text.length(),text,section==null?"":section.getValue()));
        }
        return result;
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
