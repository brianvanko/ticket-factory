import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', '.next/**', 'next-env.d.ts', 'src/api-types.ts'] },
  ...tseslint.configs.recommended,
);
