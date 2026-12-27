# Load test results

Run: 2026-12-25T10:41:50.954Z. k6 `k6 v0.54.0 (commit/baba871c8a, go1.23.1, linux/amd64)`, Node v22.23.5, 2 x Intel(R) Xeon(R) Processor @ 2.30GHz, 7.8 GB RAM.
Fake provider latency: 50 ms per call; injected failure rate on the flaky primary: 30%.

> k6, the gateway (one Node process), Redis and the fake providers all share this one machine. MongoDB is replaced by in-memory repositories. Treat the numbers as an upper bound for the gateway on this hardware, not as a production capacity figure.

## Throughput (uncached, non-streaming)

| target req/s | achieved req/s | p50 ms | p95 ms | p99 ms | overhead p50 ms | overhead p95 ms | errors | dropped | k6 thresholds |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 99.22 | 52.25 | 54.29 | 57.34 | 2.25 | 4.29 | 0.00% | 0 | pass |
| 200 | 198.3 | 51.58 | 54.91 | 59.29 | 1.58 | 4.91 | 0.00% | 0 | pass |
| 400 | 395.26 | 52.02 | 60.77 | 70.04 | 2.02 | 10.77 | 0.00% | 0 | pass |
| 600 | 591.43 | 63.32 | 134.73 | 293.74 | 13.32 | 84.73 | 0.00% | 15 | pass |
| 800 (probe) | 791.04 | 68.22 | 179.64 | 282.25 | 18.22 | 129.64 | 0.00% | 13 | pass |

"Overhead" is the end-to-end latency minus the 50 ms the fake provider sleeps, i.e. what the gateway (plus the loopback hop and the load generator sharing the CPU) adds.

## temperature-0 traffic over 50 distinct prompts at 200 req/s for 20 s

k6 thresholds: **pass**

```json
{
  "requests": 4007,
  "hitRate": 0.986,
  "hitLatencyMs": {
    "p50": 0.93,
    "p95": 1.75,
    "p99": 4.86,
    "max": 14.45
  },
  "missLatencyMs": {
    "p50": 51.62,
    "p95": 52.66,
    "p99": 56.7,
    "max": 60.61
  }
}
```

## SSE streaming (8 chunks) at 50 req/s for 20 s

k6 thresholds: **pass**

```json
{
  "requests": 1007,
  "completeRate": 1,
  "timeToFirstByteMs": {
    "p50": 52.19,
    "p95": 53.45,
    "p99": 56.49,
    "max": 61.23
  },
  "totalMs": {
    "p50": 133.88,
    "p95": 137.4,
    "p99": 139.94,
    "max": 143.31
  }
}
```

## key limited to 60 req/min, hit with 200 requests in a burst

k6 thresholds: **pass**

```json
{
  "allowed": 60,
  "limited": 140,
  "retryAfterPresent": 1
}
```

## mixed uncached + cached + streaming traffic for 120 s

k6 thresholds: **pass**

```json
{
  "requests": 32409,
  "failedRate": 0,
  "latencyMs": {
    "p50": 51.75,
    "p95": 134.31,
    "p99": 139.79,
    "max": 291.12
  },
  "rssMbSecondHalfMin": 705.96,
  "rssMbSecondHalfMax": 706.35
}
```

RSS samples (s, MB): 5:705.98 10:705.91 15:705.96 20:706.02 25:706.17 30:706.18 35:706.2 40:705.96 45:705.96 50:705.96 55:705.96 60:706.09 65:706.09 70:706.09 75:706.35 80:706.08 85:706.08 90:706.08 95:706.08 100:706.21 105:705.96 110:705.96 115:705.96 120:705.96 120:705.96

## alias with a primary failing 30% of calls, 100 req/s for 20 s

k6 thresholds: **pass**

```json
{
  "requests": 2007,
  "servedRate": 1,
  "attemptsOne": 1906,
  "attemptsTwoPlus": 95,
  "servedByFallbackProvider": 1754,
  "latencyMs": {
    "p50": 52.39,
    "p95": 95.58,
    "p99": 309.15,
    "max": 379.19
  }
}
```

