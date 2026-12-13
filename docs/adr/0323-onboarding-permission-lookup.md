# F-PRF-02 Bound permission lookups during owner package generation

Onboarding checks the operator's current access before reading each protected source and again before admitting delivery. Under tenant isolation PostgreSQL sometimes joined 85 distinct roles to a catalog of 728 permissions by scanning the requested roles once per catalog entry. The join rejected 61,795 pairs. That work repeated while generating the two owner documents.

Select the distinct roles of the requested accounts in the existing statement and filter the tenant's role permissions by that set. Resolve each permission through its original ID and tenant. The correlated lookup uses `OFFSET 0` to prevent PostgreSQL from flattening it into a catalog-wide join. It skips no records. Keep every assignment, condition, validity window, enrollment check and revocation visible in the same snapshot. No permission result survives the statement.

The integration test uses the restricted application role and the actual repository query. It checks all 85 mappings and bounds comparisons under a nested loop plan. The planner settings apply only to that test transaction. Production retains the database defaults.
