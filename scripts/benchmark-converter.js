// Helper function to extract resource type from group string
function extractResourceType(group) {
    const parts = group.split('::');
    if (parts.length >= 3) {
        return parts[2]; // e.g., "::create::Patient" -> "Patient"
    }
    return group;
}

// Helper function to extract operation type from group string
function extractOperationType(group) {
    const parts = group.split('::');
    if (parts.length >= 2) {
        return parts[1]; // e.g., "::create::Patient" -> "create"
    }
    return group;
}

// Helper function to group metrics by operation and resource type
function groupMetricsByOperationAndResource(results) {
    const grouped = new Map();

    for (const result of results) {
        if (!result.metric.group) continue;

        const operation = extractOperationType(result.metric.group);
        const resourceType = extractResourceType(result.metric.group);
        const server = result.metric.fhirimpl;
        const value = parseInt(result.value[1]);

        if (!grouped.has(operation)) {
            grouped.set(operation, new Map());
        }

        const operationGroup = grouped.get(operation);
        if (!operationGroup.has(resourceType)) {
            operationGroup.set(resourceType, new Map());
        }

        const resourceGroup = operationGroup.get(resourceType);
        resourceGroup.set(server, value);
    }

    return grouped;
}

// Helper function to create benchmark data points from grouped metrics
function createBenchmarkDataPoints(groupedMetrics) {
    const dataPoints = [];

    for (const [resourceType, serverMetrics] of groupedMetrics) {
        const dataPoint = {
            category: resourceType,
            aidbox: 0,
            medplum: 0,
            hapi: 0,
            wso2: 0,
            microsoft: 0,
            intersystems: 0
        };

        for (const [server, value] of serverMetrics) {
            if (server in dataPoint) {
                dataPoint[server] = Math.round(value);
            }
        }

        dataPoints.push(dataPoint);
    }

    return dataPoints;
}

// Helper function to get total RPS for each server
function getTotalRPS(results, precision = 0) {
    const serverTotals = new Map();

    for (const result of results) {
        const server = result.metric.fhirimpl;
        const value = parseFloat(result.value[1]);

        if (!serverTotals.has(server)) {
            serverTotals.set(server, 0);
        }

        serverTotals.set(server, serverTotals.get(server) + value);
    }

    const dataPoint = {
        category: 'Total',
        aidbox: precision == 0 ? Math.round(serverTotals.get('aidbox') || 0) : parseFloat((serverTotals.get('aidbox') || 0).toFixed(precision)),
        medplum: precision == 0 ? Math.round(serverTotals.get('medplum') || 0) : parseFloat((serverTotals.get('medplum') || 0).toFixed(precision)),
        hapi: precision == 0 ? Math.round(serverTotals.get('hapi') || 0) : parseFloat((serverTotals.get('hapi') || 0).toFixed(precision)),
        wso2: precision == 0 ? Math.round(serverTotals.get('wso2') || 0) : parseFloat((serverTotals.get('wso2') || 0).toFixed(precision)),
        microsoft: precision == 0 ? Math.round(serverTotals.get('microsoft') || 0) : parseFloat((serverTotals.get('microsoft') || 0).toFixed(precision)),
        intersystems: precision == 0 ? Math.round(serverTotals.get('intersystems') || 0) : parseFloat((serverTotals.get('intersystems') || 0).toFixed(precision))
    };

    return [dataPoint];
}

// One value per server from a per-server instant query (a single category).
function perServer(result, category, scale = 1, precision = 0) {
    const data = {
        category,
        aidbox: 0,
        medplum: 0,
        hapi: 0,
        wso2: 0,
        microsoft: 0,
        intersystems: 0
    };
    for (const r of result || []) {
        if (r.metric.fhirimpl in data) {
            data[r.metric.fhirimpl] = parseFloat((parseFloat(r.value[1]) / scale).toFixed(precision));
        }
    }
    return [data];
}

// Servers without a usable FHIR Bulk Data $export; runner.sh skips them for
// k6/export.js, and the report shows "Not supported" instead of a zero.
//   wso2         — not implemented (checked on 2.2.0)
//   intersystems — no $export on the FHIR endpoint (needs a Bulk FHIR Coordinator)
const EXPORT_NOT_SUPPORTED = ['wso2', 'intersystems'];

// Main conversion function
export function convertSourceToBenchmarkReport(
    sourceData,
    runId,
    startTime,
    endTime,
    duration
) {
    const suites = [];

    // Convert CRUD data
    if (sourceData.crud) {
        const crudSuite = {
            name: 'CRUD',
            description: 'Create, Read, Update, Delete operations',
            result: {
                label: 'Average requests per second. (Higher is better)',
                description: 'Total requests per second across all CRUD operations',
                unit: 'RPS',
                data: getTotalRPS(sourceData.crud.summary.data.result)
            },
            test_cases: []
        };

        // Group P99 metrics by operation
        if (sourceData.crud.test_cases) {
            const groupedMetrics = groupMetricsByOperationAndResource(sourceData.crud.test_cases.data.result);

            // Create test cases for each operation
            for (const [operation, resourceGroups] of groupedMetrics) {
                const testCase = {
                    label: `${operation.charAt(0).toUpperCase() + operation.slice(1)} resource latency (Lower is better)`,
                    description: `P99 in milliseconds per each resource type for ${operation} operations`,
                    unit: 'MS',
                    data: createBenchmarkDataPoints(resourceGroups)
                };

                crudSuite.test_cases.push(testCase);
            }
        }

        suites.push(crudSuite);
    }

    // Convert Import data
    if (sourceData.import) {
        const importSuite = {
            name: 'Import',
            description: 'Bulk import of Synthea transaction bundles by 20 concurrent clients (10 for Microsoft FHIR, which runs out of memory with 20)',
            result: {
                label: 'Average requests per second. (Higher is better)',
                description: 'Total requests per second for import operations',
                unit: 'RPS',
                data: getTotalRPS(sourceData.import.summary.data.result, 2)
            },
            test_cases: []
        };

        // Add import test cases if available
        if (sourceData.import.test_cases) {
            let data = {
                category: 'Import',
                aidbox: 0,
                medplum: 0,
                hapi: 0,
                wso2: 0,
                microsoft: 0,
                intersystems: 0
            }
            sourceData.import.test_cases.data.result.forEach(result => {
                data[result.metric.fhirimpl] = Math.round(parseFloat(result.value[1]))
            })

            const testCase = {
                label: 'Import Resources per second (Higher is better)',
                description: 'Number of resources the server stored per second (entries it confirmed with a 2xx status)',
                unit: 'RPS',
                data: [data]
            };
            importSuite.test_cases.push(testCase);
        }

        // How much of the dataset each server actually holds afterwards: every
        // suite after the import runs on it. Every server is sent the same
        // entries, so stored + not stored is the dataset size.
        if (sourceData.import.stored) {
            const failed = new Map((sourceData.import.failed?.data.result || [])
                .map(r => [r.metric.fhirimpl, parseFloat(r.value[1])]));
            const submitted = Math.max(0, ...sourceData.import.stored.data.result
                .map(r => parseFloat(r.value[1]) + (failed.get(r.metric.fhirimpl) || 0)));
            importSuite.test_cases.push({
                label: 'Imported resources (Higher is better)',
                description: `Resources the server stored, out of the ${submitted} sent in the import bundles; ` +
                    'a server below that runs every later suite on part of the dataset',
                unit: 'resources',
                data: perServer(sourceData.import.stored.data.result, 'Import')
            });
        }

        suites.push(importSuite);
    }

    // Convert Search data
    if (sourceData.search) {
        const searchSuite = {
            name: 'FHIR Search',
            description: 'Search operations',
            result: {
                label: 'Average requests per second. (Higher is better)',
                description: 'Total requests per second across all search operations',
                unit: 'RPS',
                data: getTotalRPS(sourceData.search.summary.data.result)
            },
            test_cases: []
        };

        // Group P99 metrics by operation
        if (sourceData.search.test_cases) {
            const groupedMetrics = groupMetricsByOperationAndResource(sourceData.search.test_cases.data.result);

            // Create test cases for each operation
            for (const [operation, resourceGroups] of groupedMetrics) {
                const testCase = {
                    label: `${operation.charAt(0).toUpperCase() + operation.slice(1)} search latency (Lower is better)`,
                    description: `P99 in milliseconds per each resource type for ${operation} operations`,
                    unit: 'MS',
                    data: createBenchmarkDataPoints(resourceGroups)
                };

                searchSuite.test_cases.push(testCase);
            }
        }

        suites.push(searchSuite);
    }

    // Convert Bulk export data (k6/export.js)
    if (sourceData.export && sourceData.export.summary) {
        const exportSuite = {
            name: 'Export',
            description: 'FHIR Bulk Data $export of the whole dataset to NDJSON: Aidbox and Medplum write to S3 (RustFS), Microsoft FHIR to Azure Blob (Azurite), HAPI to its own database',
            not_supported: EXPORT_NOT_SUPPORTED,
            result: {
                label: 'Export throughput, MB per second (Higher is better)',
                description: 'Size of the NDJSON output divided by the time from the $export kick-off to the completed manifest',
                unit: 'MB/s',
                data: getTotalRPS(sourceData.export.summary.data.result, 1)
            },
            test_cases: []
        };

        // Resources/s compares servers on equal terms; MB/s doesn't quite: the
        // same resource takes a different number of bytes on each server (id
        // format, meta, references), so equal work can differ in size.
        if (sourceData.export.resources_per_second) {
            exportSuite.test_cases.push({
                label: 'Export throughput, resources per second (Higher is better)',
                description: 'Resources exported (NDJSON lines) divided by the time from the $export kick-off to the completed manifest',
                unit: 'resources/s',
                data: perServer(sourceData.export.resources_per_second.data.result, 'Export')
            });
        }

        if (sourceData.export.duration) {
            exportSuite.test_cases.push({
                label: 'Export duration (Lower is better)',
                description: 'Seconds from the $export kick-off to the completed manifest',
                unit: 's',
                data: perServer(sourceData.export.duration.data.result, 'Export')
            });
        }

        if (sourceData.export.resources) {
            exportSuite.test_cases.push({
                label: 'Exported resources',
                description: 'Resources in the NDJSON output (lines, counted by reading it back)',
                unit: 'resources',
                data: perServer(sourceData.export.resources.data.result, 'Export')
            });
        }

        if (sourceData.export.size) {
            exportSuite.test_cases.push({
                label: 'Exported data',
                description: 'Total size of the NDJSON output in MB (10^6 bytes)',
                unit: 'MB',
                data: perServer(sourceData.export.size.data.result, 'Export', 1e6)
            });
        }

        suites.push(exportSuite);
    }

    return {
        runid: runId,
        start_time: startTime,
        end_time: endTime,
        duration: duration,
        suites: suites
    };
}

// Helper function to generate run ID from timestamp
export function generateRunId() {
    return new Date().toISOString();
}

// Helper function to calculate duration from start and end times
export function calculateDuration(startTime, endTime) {
    const start = new Date(startTime).getTime();
    const end = new Date(endTime).getTime();
    return end - start;
}

// Convenience function to convert with provided (or auto-generated) metadata.
// runId/startTime/endTime come from CI; only fall back to a generated runId when
// nothing is supplied. Duration is computed from real times — 0 if end is unknown
// (better than a fabricated value).
export function convertSourceData(sourceData, runId, startTime, endTime) {
    const rid = runId || generateRunId();
    const start = startTime || rid;
    const end = endTime || null;
    const duration = end ? calculateDuration(start, end) : 0;

    return convertSourceToBenchmarkReport(sourceData, rid, start, end || start, duration);
}