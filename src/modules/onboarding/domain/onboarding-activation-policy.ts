import {z} from "zod";

export const onboardingActivationEffects=["WORKFLOWS","DOCUMENTS","EMAIL","TASKS","NOTIFICATION"]as const;
export const onboardingActivationEffectSchema=z.enum(onboardingActivationEffects);
export const onboardingActivationDependencies:Readonly<Record<typeof onboardingActivationEffects[number],readonly typeof onboardingActivationEffects[number][]>>={WORKFLOWS:[],DOCUMENTS:["WORKFLOWS"],EMAIL:["DOCUMENTS"],TASKS:["WORKFLOWS"],NOTIFICATION:["EMAIL","TASKS"]};
export const onboardingActivationEffectOrderSchema=z.array(onboardingActivationEffectSchema).length(onboardingActivationEffects.length).superRefine((effects,context)=>{
 if(new Set(effects).size!==onboardingActivationEffects.length)context.addIssue({code:"custom",message:"all_activation_effects_exactly_once"});
 for(const kind of onboardingActivationEffects)for(const dependency of onboardingActivationDependencies[kind])if(effects.indexOf(dependency)>=effects.indexOf(kind))context.addIssue({code:"custom",message:"activation_dependency_order_required"});
});

/** Required effects come from the locked product contract; retry choices require approved configuration. */
export const onboardingActivationPolicySchema=z.object({
 modes:z.array(z.literal("BACKGROUND")).length(1),
 effects:onboardingActivationEffectOrderSchema,
 retry:z.object({max_attempts:z.number().int().min(1).max(25),backoff_seconds:z.number().int().min(1).max(3600)}).strict()
}).strict();
export type OnboardingActivationPolicy=z.infer<typeof onboardingActivationPolicySchema>;
