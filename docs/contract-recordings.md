# Intended changes of contract recordings

The contract suite records what the application did before the rewrite (FND-006, #109) in
`test/integration-test/contracts/__snapshots__`. A rewrite must not change a recording. This list names every merge into
`main` that touched one that already existed, up to #673, with what changed. It exists for the Stage F exit gate (#120).

Each entry of the recordings was compared before and after each merge, not only the descriptions of the pull requests.
Expectations written in the test files themselves are not part of this comparison. When you change a recording on
purpose, say so in the pull request and add a row.

## Changed values

| Pull request | What changed in the recordings                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #257         | `editMonitor` stores the fields that kept their old value, such as the bearer token and the OAuth settings. `add` and `editMonitor` store `snmpV3Username`.                                                                      |
| #376         | GoAlert and SMSPlanet send form fields instead of `[object Object]`; GoAlert has a `dedup` key and closes the alert. An HTTP monitor with a JSON body and its own content type has a new case.                                   |
| #378         | "Went Offline" of Fluxer is the right UTC time.                                                                                                                                                                                  |
| #379         | AlertNow: monitor name, own event ID, an alert for up. SIGNL4: own ID for each monitor. SMSManager: gateway, and encoded parameters. DingDing: mentions. Bitrix24: colours of up and down.                                       |
| #482         | SMSEagle API v1: stored encoding and priority instead of a duration, no message in a ring call, a request also without a stored API or recipient type. Only a confirmation counts as sent, and other answers have a clear error. |
| #492         | PushPlus, ServerChan and SpugPush: an answer without the code for success is a failure. PushDeer: a clear text for an answer that it does not document.                                                                          |
| #506         | Cellsynt: only an answer that starts with `OK:` is a success. See [below](#not-in-the-text-of-the-pull-request).                                                                                                                 |
| #507         | PagerDuty, Splunk On-Call, FlashDuty and PagerTree: a link to the monitor. PagerDuty and Splunk On-Call: an own ID for tests and for warnings about certificates and domains. These four and Bark answer "Sent Successfully.".   |
| #540         | Discord: `wait=true` in the address of every request.                                                                                                                                                                            |
| #551         | SMS.ir: a refusal is a failure. SMSEagle API v2, ClickSend, PromoSMS and Octopush v1: a clear text instead of an error of the engine.                                                                                            |
| #552         | Aliyun: HTTPS instead of HTTP.                                                                                                                                                                                                   |
| #556         | Aliyun: the error shows the code, and an answer without a code says so.                                                                                                                                                          |
| #564         | EgoSMS: only an answer that starts with `OK` is a success, and the reply no longer repeats the answer. Cases for SMSC and SMSManager are new, so the numbers in the names of 29 later cases moved. Their content is the same.    |
| #610         | SIP: the status line of the server instead of "The monitor implementation is incorrect…".                                                                                                                                        |
| #611         | Port monitor: TLS works for a host that is an IP address, so the certificate is checked, and a check for an expected alert reaches the server. STARTTLS in the last line of the answer to `EHLO` is recognized.                  |
| #614         | gRPC: no stray quote and plus signs in the texts.                                                                                                                                                                                |

## Same content

| Pull request                       | What changed in the files                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #473                               | One entry for each provider became one for each message. The 96 old entries hold the same lines as the new ones, apart from placeholders (for example `<Tokyo time>` for `<local time>`, and `<version>` for the version in HaloPSA). The old `webhook/form` is now `webhook/form-data`; the new `webhook/form` is another case. New providers, settings and replies were added. |
| #483, #521, #579, #625, #654, #666 | New entries only.                                                                                                                                                                                                                                                                                                                                                                |

#248, #596, #663, #671 and #672 only added new files.

## Not in the text of the pull request

- **#506** does not mention the change for Cellsynt. It contains the commits of #504, whose text explains it (#466).

The text of every other pull request in the first table explains the changes listed there.
