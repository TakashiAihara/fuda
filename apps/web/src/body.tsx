import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

/**
 * What a section or a node's note says, as markdown. Most of it comes from
 * agents. No rehype-raw, so HTML stays text. Images show their alt only: an
 * image element would be fetched the moment this is shown, from any address the
 * agent wrote, LAN included. A single newline is a line break, because agents
 * write plain lines as often as markdown.
 */
export function Body({ text }: { text: string }) {
  return (
    <div className="body">
      <Markdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
          img: ({ alt }) => (
            <span className="image-alt">[{alt === undefined || alt === '' ? 'image' : alt}]</span>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
