// Core module exports
export * from './type-c-module.js';
export * from './type-c-validator.js';
export * from './workspace/tc-module.js';
export * from './workspace/tc-lockfile.js';
export * from './workspace/tc-manifest-validate.js';

// Generated Langium exports (AST + language metadata)
export * from './generated/ast.js';
export * from './generated/grammar.js';
export * from './generated/module.js';
export * from './workspace/tc-source-encoding.js';
export { MAX_NESTING_LEVELS, SERVER_STACK_MB } from './parser/tc-parser.js';
