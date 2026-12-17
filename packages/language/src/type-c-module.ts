import { createGrammarConfig, inject, type LangiumCoreServices, type Module } from 'langium';
import { createDefaultModule, createDefaultSharedModule, type DefaultSharedModuleContext, type LangiumServices, type LangiumSharedServices, type PartialLangiumServices } from 'langium/lsp';
import { TypeCTokenBuilder } from './parser/tc-token-builder.js';
import { TypeCLexer } from './parser/tc-lexer.js';
import { TypeCLookaheadStrategy } from './parser/tc-lookahead.js';
import { createTypeCParser } from './parser/tc-parser.js';
import { TypeCValueConverter } from './parser/tc-value-converter.js';
import { TypeCDocumentationProvider } from './documentation/tc-documentation-provider.js';
import { TypeCCompletionProvider, TypeCSemanticTokenProvider } from './documentation/tc-symbols.js';
import { TypeCHoverProvider } from './documentation/tc-hover-provider.js';
import { TypeCGeneratedModule, TypeCGeneratedSharedModule } from './generated/module.js';
import { TypeCScopeComputation } from './scope-system/tc-scope-computation.js';
import { TypeCScopeProvider } from './scope-system/tc-scope-provider.js';
import { TypeCTypeProvider } from './typing/type-c-type-provider.js';
import { TypeCTypeSystemValidator } from './validations/type-system-validations.js';
import { FunctionOverloadValidator } from './validations/function-overload-validations.js';
import { TypeCVariableUsageValidator } from './validations/variable-usage-validation.js';
import { TypeCVariableInitializerValidator } from './validations/variable-initializer-validation.js';
import { DuplicateValidator } from './validations/duplicate-validations.js';
import { TypeCControlFlowValidator } from './validations/control-flow-validation.js';
import { TypeCStaticContextValidator } from './validations/static-context-validations.js';
import { TypeCClassInterfaceValidator } from './validations/class-interface-validations.js';
import { TypeCDeclarationValidator } from './validations/declaration-validations.js';
import { TypeCImportValidator } from './validations/import-validations.js';
import { TypeCArrowValidator } from './validations/arrow-validations.js';
import { TypeCLiteralValidator } from './validations/literal-validations.js';
import { TypeCSplitOperatorValidator } from './validations/split-operator-validations.js';
import { TypeCStatementSyntaxValidator } from './validations/statement-syntax-validations.js';
import { TypeCSharedValidator } from './validations/shared-validations.js';
import { TypeCFormValidator } from './validations/form-validations.js';
import { TypeCLimitValidator } from './validations/limit-validations.js';
import { TypeCConcurrencyValidator } from './validations/concurrency-validations.js';
import { TypeCFlowValidator } from './validations/flow-validations.js';
import { TCWorkspaceManager } from './workspace/tc-workspace-manager.js';
import { TypeCAstNodeLocator } from './workspace/tc-ast-node-locator.js';
import { TypeCSourceEncodingValidator } from './validations/source-encoding-validation.js';
import { registerValidationChecks } from './type-c-validator.js';
import { TypeCLinker } from './linking/tc-linker.js';
import { TypeCTypeUtils } from './typing/type-utils.js';
import { TypeCTypeFactory } from './typing/type-factory.js';
import { CallTargets } from './flow/call-targets.js';
import { GenericInstances } from './flow/generic-instances.js';

/**
 * Declaration of custom services - add your own service classes here.
 */
export type TypeCAddedServices = {
    references: {
        ScopeComputation: TypeCScopeComputation,
        ScopeProvider: TypeCScopeProvider,
        Linker: TypeCLinker
    },
    typing: {
        TypeProvider: TypeCTypeProvider
        TypeUtils: TypeCTypeUtils
        TypeFactory: TypeCTypeFactory
    },
    validation: {
        TypeSystemValidator: TypeCTypeSystemValidator,
        FunctionOverloadValidator: FunctionOverloadValidator,
        VariableUsageValidator: TypeCVariableUsageValidator,
        VariableInitializerValidator: TypeCVariableInitializerValidator,
        DuplicateValidator: DuplicateValidator,
        ControlFlowValidator: TypeCControlFlowValidator,
        StaticContextValidator: TypeCStaticContextValidator,
        ClassInterfaceValidator: TypeCClassInterfaceValidator,
        DeclarationValidator: TypeCDeclarationValidator,
        ImportValidator: TypeCImportValidator,
        ArrowValidator: TypeCArrowValidator,
        LiteralValidator: TypeCLiteralValidator,
        SplitOperatorValidator: TypeCSplitOperatorValidator,
        StatementSyntaxValidator: TypeCStatementSyntaxValidator,
        SharedValidator: TypeCSharedValidator,
        FormValidator: TypeCFormValidator,
        LimitValidator: TypeCLimitValidator,
        ConcurrencyValidator: TypeCConcurrencyValidator,
        FlowValidator: TypeCFlowValidator
    },
    documentation: {
        DocumentationProvider: TypeCDocumentationProvider
    },
    flow: {
        CallTargets: CallTargets,
        GenericInstances: GenericInstances
    }
}

/**
 * Union of Langium default services and your custom services - use this as constructor parameter
 * of custom service classes.
 */
export type TypeCServices = LangiumServices & TypeCAddedServices

/**
 * Dependency injection module that overrides Langium default services and contributes the
 * declared custom services. The Langium defaults can be partially specified to override only
 * selected services, while the custom services must be fully specified.
 */
export const TypeCModule: Module<TypeCServices, PartialLangiumServices & TypeCAddedServices> = {
    parser: {
        GrammarConfig: (services: LangiumCoreServices) => ({ ...createGrammarConfig(services), multilineCommentRules: ["ML_COMMENT"] }),
        TokenBuilder: () => new TypeCTokenBuilder(),
        Lexer: (services: LangiumCoreServices) => new TypeCLexer(services),
        LangiumParser: (services: LangiumCoreServices) => createTypeCParser(services),
        ParserConfig: () => ({ lookaheadStrategy: new TypeCLookaheadStrategy({ logging: () => { } }) }),
        ValueConverter: () => new TypeCValueConverter(),
    },
    validation: {
        DocumentValidator: (services: TypeCServices) => new TypeCSourceEncodingValidator(services),
        TypeSystemValidator: (services: TypeCServices) => new TypeCTypeSystemValidator(services),
        FunctionOverloadValidator: (services: TypeCServices) => new FunctionOverloadValidator(services),
        VariableUsageValidator: () => new TypeCVariableUsageValidator(),
        VariableInitializerValidator: () => new TypeCVariableInitializerValidator(),
        DuplicateValidator: (services: TypeCServices) => new DuplicateValidator(services),
        ControlFlowValidator: () => new TypeCControlFlowValidator(),
        StaticContextValidator: (services: TypeCServices) => new TypeCStaticContextValidator(services),
        ClassInterfaceValidator: (services: TypeCServices) => new TypeCClassInterfaceValidator(services),
        DeclarationValidator: (services: TypeCServices) => new TypeCDeclarationValidator(services),
        ImportValidator: (services: TypeCServices) => new TypeCImportValidator(services),
        ArrowValidator: () => new TypeCArrowValidator(),
        LiteralValidator: (services: TypeCServices) => new TypeCLiteralValidator(services),
        SplitOperatorValidator: () => new TypeCSplitOperatorValidator(),
        StatementSyntaxValidator: () => new TypeCStatementSyntaxValidator(),
        SharedValidator: (services: TypeCServices) => new TypeCSharedValidator(services),
        FormValidator: (services: TypeCServices) => new TypeCFormValidator(services),
        LimitValidator: (services: TypeCServices) => new TypeCLimitValidator(services),
        ConcurrencyValidator: (services: TypeCServices) => new TypeCConcurrencyValidator(services),
        FlowValidator: (services: TypeCServices) => new TypeCFlowValidator(services)
    },
    workspace: {
        AstNodeLocator: () => new TypeCAstNodeLocator(),
    },
    references: {
        ScopeComputation: (services: LangiumServices) => new TypeCScopeComputation(services),
        ScopeProvider: (services: TypeCServices) => new TypeCScopeProvider(services),
        Linker: (services: TypeCServices) => new TypeCLinker(services),
    },
    typing: {
        TypeProvider: (services: TypeCServices) => new TypeCTypeProvider(services),
        TypeUtils: (services: TypeCServices) => new TypeCTypeUtils(services),
        TypeFactory: (services: TypeCServices) => new TypeCTypeFactory(services)
    },
    documentation: {
        DocumentationProvider: (services: TypeCServices) => new TypeCDocumentationProvider(services)
    },
    flow: {
        CallTargets: (services: TypeCServices) => new CallTargets(services),
        GenericInstances: (services: TypeCServices) => new GenericInstances(services)
    },
    lsp: {
        CompletionProvider: (services: TypeCServices) => new TypeCCompletionProvider(services),
        SemanticTokenProvider: (services: TypeCServices) => new TypeCSemanticTokenProvider(services),
        HoverProvider: (services: TypeCServices) => new TypeCHoverProvider(services)
    }
};

export const TypeCSharedModule = {
    workspace: {
        WorkspaceManager: (services: LangiumSharedServices) => new TCWorkspaceManager(services),
    }
};

/**
 * Create the full set of services required by Langium.
 *
 * First inject the shared services by merging two modules:
 *  - Langium default shared services
 *  - Services generated by langium-cli
 *
 * Then inject the language-specific services by merging three modules:
 *  - Langium default language-specific services
 *  - Services generated by langium-cli
 *  - Services specified in this file
 *
 * @param context Optional module context with the LSP connection
 * @returns An object wrapping the shared services and the language-specific services
 */
export function createTypeCServices(context: DefaultSharedModuleContext): {
    shared: LangiumSharedServices,
    TypeC: TypeCServices
} {
    const shared = inject(
        createDefaultSharedModule(context),
        TypeCGeneratedSharedModule,
        TypeCSharedModule
    );
    const TypeC = inject(
        createDefaultModule({ shared }),
        TypeCGeneratedModule,
        TypeCModule
    );
    shared.ServiceRegistry.register(TypeC);
    registerValidationChecks(TypeC);
    if (!context.connection) {
        // We don't run inside a language server
        // Therefore, initialize the configuration provider instantly
        shared.workspace.ConfigurationProvider.initialized({});
    }
    return { shared, TypeC };
}
