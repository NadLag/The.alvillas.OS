# Company report boundary queries

F-PRF-01 and F-PRF-02

The 500-property rehearsal on the revised session path still timed out on company reports. The retained 100-property plan scanned all 180,001 journals twice for two UTC boundary periods. With text parameters PostgreSQL also converted stored currency codes to text, preventing use of the currency and date columns in the daily projection index.

Keep the daily projection and the original sealed postings in a single statement. Make the UTC bounds available to the planner at each use. Select the two partial periods as separate range predicates on the original journal timestamp. Cast each currency parameter to the indexed PostgreSQL character type. This preserves opening cash, period-only income, tenant scope and the exclusive end instant.

On a separate PostgreSQL 17 fixture with 90,000 journals and 270,000 postings, both generic and custom prepared plans used the existing daily projection, journal time and posting transaction indexes. All 51 result rows matched the previous query byte for byte. Temporary writes fell from 2,371 blocks to zero. The authenticated 500-property workload remains the acceptance test.
