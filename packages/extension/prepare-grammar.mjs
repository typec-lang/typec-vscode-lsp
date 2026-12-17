import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const file = 'syntaxes/type-c.tmLanguage.json';
const grammar = JSON.parse(readFileSync('../language/' + file, 'utf8'));

// Langium can't infer the delimiters from lexer rules that also accept
// unterminated input. TextMate needs explicit boundaries across lines.
grammar.repository.comments.patterns = [
    { name: 'comment.block.type-c', begin: '/\\*', end: '\\*/' },
    { name: 'comment.line.type-c', begin: '//', end: '(?=$)' }
];

// Keep comment markers inside strings literal. Strings end at the line
// boundary even when the closing quote is missing.
grammar.patterns.unshift({
    name: 'string.quoted.double.type-c',
    begin: '(?:\\bb)?"',
    end: '"|(?=$)',
    patterns: [{ include: '#string-character-escape' }]
});

mkdirSync('syntaxes', { recursive: true });
writeFileSync(file, JSON.stringify(grammar, null, 2) + '\n');
