// A small highlighter: comments, strings, numbers and common keywords.
// It is close enough to read by. Swap in CodeMirror or Monaco for exact grammar.

const KEYWORDS = new Set((
  "and as async await break case catch class const continue def default del do elif else enum except export extends " +
  "false False finally for from fn func function go if impl implements import in interface is lambda let match mut new " +
  "nil None not null or package pass private protected pub public raise return self static struct super switch this " +
  "throw true True try type typeof undefined use var void while with yield select where insert update delete join"
).split(" "));

const STRING = String.raw`"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|` + "`(?:\\\\.|[^`\\\\])*`?";
const WORDS = String.raw`(\b\d[\w.]*)|([A-Za-z_]\w*)`;
const HASH = new RegExp(`(#.*)|(${STRING})|${WORDS}`, "g");
const SLASH = new RegExp(String.raw`(\/\/.*|\/\*[\s\S]*?(?:\*\/|$))|(${STRING})|${WORDS}`, "g");
const MARKUP = /(<!--[\s\S]*?(?:-->|$))|("[^"\n]*")|(\b\d[\w.]*)|(<\/?[A-Za-z][\w-]*|[A-Za-z_]\w*)/g;

const escape = (text) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

export function highlight(code, name) {
  if (code.length > 80_000) return escape(code); // keep typing fast in large files
  const extension = name.split(".").pop().toLowerCase();
  if (["txt", "md"].includes(extension)) return escape(code);
  let rule = SLASH;
  if (["py", "sh", "rb", "yml", "yaml", "toml"].includes(extension)) rule = HASH;
  if (["html", "htm", "xml", "svg"].includes(extension)) rule = MARKUP;
  let result = "";
  let last = 0;
  for (const match of code.matchAll(rule)) {
    const [text, comment, string, number, word] = match;
    const kind = comment ? "c" : string ? "s" : number ? "n"
      : word.startsWith("<") || KEYWORDS.has(word) ? "k" : "";
    result += escape(code.slice(last, match.index));
    result += kind ? `<span class="${kind}">${escape(text)}</span>` : escape(text);
    last = match.index + text.length;
  }
  return result + escape(code.slice(last));
}
