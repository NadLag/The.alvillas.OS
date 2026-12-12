import { defineConfig } from 'vitest/config';
import original from '../vitest.config.ts';

export default defineConfig({ ...original, test: { ...original.test, include: ['.tmp/native-service-capacity.test.ts'] } });
