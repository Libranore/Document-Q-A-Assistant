package local.workspace;

import org.commonmark.node.*;
import org.commonmark.parser.IncludeSourceSpans;
import org.commonmark.parser.Parser;
import org.commonmark.renderer.text.TextContentRenderer;

final class ManualMarkdown {
    static final Parser PARSER = Parser.builder().includeSourceSpans(IncludeSourceSpans.BLOCKS).build();
    static final TextContentRenderer TEXT = TextContentRenderer.builder().build();

    static boolean hasBody(Node node) {
        if (node instanceof Heading) return false;
        String literal = null;
        if (node instanceof Text text) literal = text.getLiteral();
        else if (node instanceof Code code) literal = code.getLiteral();
        else if (node instanceof FencedCodeBlock code) literal = code.getLiteral();
        else if (node instanceof IndentedCodeBlock code) literal = code.getLiteral();
        else if (node instanceof HtmlBlock html) literal = visibleHtml(html.getLiteral());
        else if (node instanceof HtmlInline html) literal = visibleHtml(html.getLiteral());
        if (literal != null) return literal.codePoints().anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c));
        for (Node child = node.getFirstChild(); child != null; child = child.getNext()) {
            if (hasBody(child)) return true;
        }
        return false;
    }

    private static String visibleHtml(String html) {
        return html.replaceAll("(?s)<!--.*?(?:-->|$)", "");
    }
}
