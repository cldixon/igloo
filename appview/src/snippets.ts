/** How to load a dataset. Names are validated by their pattern, so they are safe to quote. */
export const pythonSnippet = (name: string) => `import igloo\n\ndata = igloo.load("${name}")`;
export const cliSnippet = (name: string) => `igloo get ${name}`;
