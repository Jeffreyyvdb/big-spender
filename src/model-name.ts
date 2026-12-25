const PRIVATE_PATH = /(^|[^a-z])arn:|:\/\/|^\/|(^|\/)projects\/|^[^/]*\.[a-z]{2,}(:\d+)?\//i;

/**
 * A model name can be a cloud resource id or gateway URL, which may carry an account id. Only
 * its last segment is kept. An ordinary `vendor/model` name is unchanged. The collector is a
 * standalone file, so it has its own copy; test/model-name.test.ts holds both to the same cases.
 */
export function publicModelName(model: string): string {
	if (!PRIVATE_PATH.test(model)) return model;
	const last = model.split(/[?#]/)[0].split('/').filter(Boolean).at(-1) ?? '';
	return (/(^|[^a-z])arn:/i.test(last) ? last.split(':').at(-1) : last) || 'unknown';
}
