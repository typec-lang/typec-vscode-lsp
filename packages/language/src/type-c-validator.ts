import type { TypeCServices } from './type-c-module.js';
import { TypeCBaseValidation } from './validations/base-validation.js';

/**
 * Register custom validation checks.
 */
export function registerValidationChecks(services: TypeCServices) {
    const registry = services.validation.ValidationRegistry;
    const validations: TypeCBaseValidation[] = [
        services.validation.TypeSystemValidator,
        services.validation.FunctionOverloadValidator,
        services.validation.VariableUsageValidator,
        services.validation.DuplicateValidator,
        services.validation.VariableInitializerValidator,
        services.validation.ControlFlowValidator,
        services.validation.StaticContextValidator,
        services.validation.ClassInterfaceValidator,
        services.validation.DeclarationValidator,
        services.validation.ImportValidator,
        services.validation.ArrowValidator,
        services.validation.LiteralValidator,
        services.validation.SplitOperatorValidator,
        services.validation.StatementSyntaxValidator,
        services.validation.SharedValidator,
        services.validation.FormValidator,
        services.validation.LimitValidator,
        services.validation.ConcurrencyValidator,
        services.validation.FlowValidator,
    ]
    for (const validation of validations) {
        const checks = validation.getChecks();
        registry.register(checks, validation);
    }
}
