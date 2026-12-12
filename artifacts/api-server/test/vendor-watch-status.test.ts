import { describe, expect, it } from "vitest";
import {
  isProviderStatusSourceType,
  parseProviderStatusFeed,
  providerIncidentHasMeaningfulUpdate,
} from "../src/lib/vendor-watch-status";

describe("provider status feed normalization", () => {
  it("normalizes Statuspage incidents and their lifecycle by stable incident ID", () => {
    const first = {
      incidents: [{
        id: "incident-123",
        name: "Elevated API errors",
        status: "investigating",
        impact: "major",
        created_at: "2026-11-12T10:00:00Z",
        updated_at: "2026-11-12T10:05:00Z",
        incident_updates: [{
          id: "update-1",
          status: "investigating",
          body: "We are investigating <strong>elevated errors</strong>.",
          created_at: "2026-11-12T10:05:00Z",
        }],
      }],
    };
    const changedOnlyAtFeedLevel = structuredClone(first);
    changedOnlyAtFeedLevel.incidents[0]!.updated_at = "2026-11-12T10:06:00Z";

    const parsedFirst = parseProviderStatusFeed(
      "statuspage_incidents",
      JSON.stringify(first),
      "https://status.example.test/api/v2/incidents.json",
    );
    const parsedAgain = parseProviderStatusFeed(
      "statuspage_incidents",
      JSON.stringify(changedOnlyAtFeedLevel),
      "https://status.example.test/api/v2/incidents.json",
    );

    expect(parsedFirst[0]).toMatchObject({
      incidentIdentity: "incident-123",
      lifecycle: "investigating",
      title: "Elevated API errors",
      summary: "We are investigating elevated errors.",
      impact: "major",
    });
    expect(providerIncidentHasMeaningfulUpdate(parsedFirst[0]!, parsedAgain[0]!)).toBe(false);

    const resolved = parseProviderStatusFeed(
      "statuspage_incidents",
      JSON.stringify({
        incidents: [{
          ...first.incidents[0],
          status: "resolved",
          resolved_at: "2026-11-12T11:00:00Z",
          incident_updates: [{
            id: "update-2",
            status: "resolved",
            body: "The service is operating normally again.",
            created_at: "2026-11-12T11:00:00Z",
          }],
        }],
      }),
      "https://status.example.test/api/v2/incidents.json",
    );
    expect(resolved[0]).toMatchObject({
      incidentIdentity: "incident-123",
      lifecycle: "resolved",
      resolvedAt: new Date("2026-11-12T11:00:00Z"),
    });
    expect(providerIncidentHasMeaningfulUpdate(parsedFirst[0]!, resolved[0]!)).toBe(true);
  });

  it("keeps scheduled maintenance distinct from active incidents", () => {
    const records = parseProviderStatusFeed(
      "statuspage_maintenance",
      JSON.stringify({
        scheduled_maintenances: [{
          id: "maintenance-1",
          name: "Database upgrade window",
          status: "scheduled",
          impact: "maintenance",
          incident_updates: [{
            id: "maintenance-update-1",
            status: "scheduled",
            body: "Planned maintenance begins at 02:00 UTC.",
            created_at: "2026-11-15T02:00:00Z",
          }],
        }],
      }),
      "https://status.example.test/api/v2/scheduled-maintenances.json",
    );

    expect(records[0]).toMatchObject({
      incidentIdentity: "maintenance-1",
      kind: "maintenance",
      lifecycle: "scheduled",
      title: "Database upgrade window",
    });
  });

  it("normalizes Google Cloud JSON incident identities and resolved state", () => {
    const records = parseProviderStatusFeed(
      "google_cloud_incidents",
      JSON.stringify([{
        id: "google-incident-1",
        begin: "2026-11-12T10:00:00Z",
        end: "2026-11-12T11:00:00Z",
        modified: "2026-11-12T11:05:00Z",
        external_desc: "Cloud API service disruption in region",
        status_impact: "SERVICE_DISRUPTION",
        updates: [{
          created: "2026-11-12T10:00:00Z",
          modified: "2026-11-12T11:05:00Z",
          text: "## Resolution\nService has been restored.",
        }],
      }]),
      "https://status.cloud.google.com/incidents.json",
    );

    expect(records[0]).toMatchObject({
      incidentIdentity: "google-incident-1",
      lifecycle: "resolved",
      summary: "Resolution\nService has been restored.",
      resolvedAt: new Date("2026-11-12T11:00:00Z"),
    });
  });

  it("groups AWS status feed entries by incident instead of update GUID", () => {
    const rss = `<?xml version="1.0"?><rss><channel>
      <item><title>Service disruption: Increased Error Rates</title><link>https://status.aws.amazon.com/</link><guid>https://status.aws.amazon.com/#service-us-east-1_1789468030</guid><pubDate>Tue, 15 Sep 2026 03:27:10 GMT</pubDate><description><![CDATA[We are investigating errors.]]></description></item>
      <item><title>Service disruption: Increased Error Rates</title><link>https://status.aws.amazon.com/</link><guid>https://status.aws.amazon.com/#service-us-east-1_1789467748</guid><pubDate>Tue, 15 Sep 2026 03:22:28 GMT</pubDate><description><![CDATA[We are investigating the issue.]]></description></item>
    </channel></rss>`;
    const records = parseProviderStatusFeed(
      "aws_status_rss",
      rss,
      "https://status.aws.amazon.com/rss/all.rss",
    );

    expect(records).toHaveLength(1);
    expect(records[0]?.incidentIdentity).toBe("https://status.aws.amazon.com/#service-us-east-1");
    expect(records[0]?.updates).toHaveLength(2);
    expect(records[0]?.summary).toBe("We are investigating errors.");
  });

  it("accepts an empty Microsoft RSS feed and recognizes configured status-only sources", () => {
    expect(parseProviderStatusFeed(
      "azure_status_rss",
      "<rss><channel><title>Azure Status</title></channel></rss>",
      "https://status.azure.com/en-us/status/feed/",
    )).toEqual([]);
    expect(isProviderStatusSourceType("azure_status_rss")).toBe(true);
    expect(isProviderStatusSourceType("pricing")).toBe(false);
  });
});
