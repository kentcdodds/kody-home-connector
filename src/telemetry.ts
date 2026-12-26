import type { Event, NodeOptions } from '@sentry/node'
type Envelope = Parameters<
	ReturnType<NonNullable<NodeOptions['transport']>>['send']
>[0]

// Project the final SDK payload. HTTP data can also appear in generated trace
// attributes, exception text, breadcrumb messages and sampling metadata.
function diagnostic(event: Event): Event {
	const trace = event.contexts?.trace
	return {
		event_id: event.event_id,
		type: event.type,
		level: event.level,
		timestamp: event.timestamp,
		start_timestamp: event.start_timestamp,
		release: event.release,
		environment: event.environment,
		platform: event.platform,
		tags: { service: 'home-connector' },
		...(event.message ? { message: 'Connector diagnostic' } : {}),
		...(event.transaction ? { transaction: 'Connector operation' } : {}),
		contexts: trace
			? {
					trace: {
						trace_id: trace.trace_id,
						span_id: trace.span_id,
						parent_span_id: trace.parent_span_id,
						op: trace.op,
						status: trace.status,
					},
				}
			: undefined,
		spans: event.spans?.map(
			({
				trace_id,
				span_id,
				parent_span_id,
				op,
				status,
				start_timestamp,
				timestamp,
			}) => ({
				data: {},
				trace_id,
				span_id,
				parent_span_id,
				op,
				status,
				start_timestamp,
				timestamp,
			}),
		),
		breadcrumbs: event.breadcrumbs?.map(({ timestamp, level, type }) => ({
			timestamp,
			level,
			type,
			message: 'Connector activity',
		})),
		exception: event.exception && {
			values: event.exception.values?.map((error) => ({
				type: error.type,
				value: 'Connector error',
				stacktrace: error.stacktrace && {
					frames: error.stacktrace.frames?.map((frame) => ({
						filename: frame.filename?.split(/[?#]/, 1)[0]?.split('/').pop(),
						lineno: frame.lineno,
						colno: frame.colno,
						in_app: frame.in_app,
					})),
				},
			})),
		},
	}
}

export function minimizeDiagnostics(envelope: Envelope) {
	delete envelope[0].trace
	for (let i = envelope[1].length - 1; i >= 0; i--) {
		const item = envelope[1][i]!
		switch (item[0].type) {
			case 'transaction':
			case 'event':
				item[1] = diagnostic(item[1] as Event)
				break
			case 'client_report':
			case 'session':
			case 'sessions':
				break
			default:
				// Other payload formats have no reviewed projection.
				envelope[1].splice(i, 1)
		}
	}
}
