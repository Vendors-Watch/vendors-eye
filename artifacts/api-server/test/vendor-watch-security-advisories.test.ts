import { describe, expect, it } from "vitest";
import { SecurityAdvisoryRevision as SecurityAdvisoryRevisionSchema } from "@workspace/api-zod";
import {
  advisoryRevision,
  hasExplicitAwsAiProductEvidence,
  parseAwsSecurityBulletinArchiveDetail,
  parseAwsSecurityBulletinArchivePage,
  parseSecurityAdvisoryFeed,
  resolveAdvisoryApplicability,
  type NormalizedSecurityAdvisory,
} from "../src/lib/vendor-watch-security-advisories";

const googleFeed = (description: string, updated: string) => `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:google.com,2016:vertex-ai-security-bulletins#gcp-2026-012</id>
    <title>GCP-2026-012</title>
    <link rel="alternate" href="https://docs.cloud.google.com/vertex-ai/docs/security-bulletins#gcp-2026-012" />
    <published>2026-02-20T00:00:00Z</published>
    <updated>${updated}</updated>
    <content type="html"><![CDATA[${description}]]></content>
  </entry>
</feed>`;

const awsFeed = (description: string) => `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title>CVE-2026-10001 - Amazon Bedrock request handling issue</title>
    <link>https://aws.amazon.com/security/security-bulletins/2026-100-aws/</link>
    <guid>https://aws.amazon.com/security/security-bulletins/2026-100-aws/</guid>
    <pubDate>Mon, 02 Feb 2026 12:00:00 +0000</pubDate>
    <description><![CDATA[${description}]]></description>
  </item>
  <item>
    <title>CVE-2026-10002 - Unrelated Amazon S3 issue</title>
    <link>https://aws.amazon.com/security/security-bulletins/2026-101-aws/</link>
    <guid>https://aws.amazon.com/security/security-bulletins/2026-101-aws/</guid>
    <pubDate>Mon, 02 Feb 2026 12:00:00 +0000</pubDate>
    <description><![CDATA[An S3 bucket policy issue. No AI service is identified.]]></description>
  </item>
</channel></rss>`;

describe("official provider security advisory feeds", () => {
  it("continues to accept stored revisions without a source URL", () => {
    expect(SecurityAdvisoryRevisionSchema.safeParse({
      fingerprint: "legacy",
      observedAt: "2026-02-20T00:00:00.000Z",
      title: "Previously captured bulletin",
      description: "A saved revision without a per-revision URL.",
      publishedAt: null,
      updatedAt: null,
      severity: null,
      cves: [],
      products: [],
    }).success).toBe(true);
  });

  it("preserves Google Atom bulletin IDs, dates, source links, CVEs, severity, products and revisions", () => {
    const first = parseSecurityAdvisoryFeed(
      "google_cloud_security_advisories",
      googleFeed(
        "<p>Published: 2026-02-20</p><p>Severity: Medium</p><p>In Google Cloud Vertex AI Experiments, CVE-2026-24680 affects versions from 1.21.0 up to 1.133.0.</p>",
        "2026-02-20T00:00:00Z",
      ),
      "https://cloud.google.com/feeds/generative-ai-on-vertex-ai-security-bulletins.xml",
    );
    const revised = parseSecurityAdvisoryFeed(
      "google_cloud_security_advisories",
      googleFeed(
        "<p>Published: 2026-02-20</p><p>Updated: 2026-02-21</p><p>Severity: Medium</p><p>In Google Cloud Vertex AI Experiments, CVE-2026-24680 affects versions from 1.21.0 up to 1.133.0. Updated guidance is available.</p>",
        "2026-02-21T00:00:00Z",
      ),
      "https://cloud.google.com/feeds/generative-ai-on-vertex-ai-security-bulletins.xml",
    );

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      identity: "GCP-2026-012",
      publishedAt: "2026-02-20T00:00:00.000Z",
      updatedAt: "2026-02-20T00:00:00.000Z",
      severity: "medium",
      cves: ["CVE-2026-24680"],
      sourceUrl: "https://docs.cloud.google.com/vertex-ai/docs/security-bulletins#gcp-2026-012",
    });
    expect(first[0]?.products).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "Vertex AI Experiments",
        versions: expect.arrayContaining([
          expect.stringContaining("1.21.0 up to"),
        ]),
      }),
    ]));
    expect(revised[0]?.fingerprint).not.toBe(first[0]?.fingerprint);
    expect(advisoryRevision(first[0]!)).toMatchObject({
      fingerprint: first[0]?.fingerprint,
      sourceUrl: "https://docs.cloud.google.com/vertex-ai/docs/security-bulletins#gcp-2026-012",
    });
  });

  it("filters AWS RSS to explicit AI products and deduplicates stable bulletin identities", () => {
    const feed = awsFeed(
      "Bulletin Severity: Important. Amazon Bedrock versions from 1.0.0 through 1.0.4 are affected by CVE-2026-10001.",
    ).replace(
      "</channel>",
      `<item>
        <title>Updated bulletin 2026-100-AWS</title>
        <link>https://aws.amazon.com/security/security-bulletins/2026-100-aws/</link>
        <guid>https://aws.amazon.com/security/security-bulletins/2026-100-aws/</guid>
        <pubDate>Tue, 03 Feb 2026 12:00:00 +0000</pubDate>
        <description><![CDATA[Updated Amazon Bedrock handling details for CVE-2026-10001.]]></description>
      </item></channel>`,
    );
    const records = parseSecurityAdvisoryFeed(
      "aws_security_advisories",
      feed,
      "https://aws.amazon.com/security/security-bulletins/rss/feed/",
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      identity: "2026-100-AWS",
      title: "Updated bulletin 2026-100-AWS",
      severity: null,
      cves: ["CVE-2026-10001"],
      sourceUrl: "https://aws.amazon.com/security/security-bulletins/2026-100-aws/",
    });
    expect(records[0]?.products).toEqual([
      expect.objectContaining({ name: "Amazon Bedrock" }),
    ]);
  });

  it("parses paginated AWS archive records and keeps bulletin-level product evidence", () => {
    const page = parseAwsSecurityBulletinArchivePage(JSON.stringify({
      items: [{
        item: {
          name: "2025-042",
          additionalFields: {
            namePerson: "2025-042-AWS",
            title: "CVE-2025-12001 - Security issue in an AWS service",
            ctaLink: "/security/security-bulletins/2025-042-aws/",
            publishedDate: "2025-03-14T18:00:00Z",
          },
        },
        tags: [{ id: "GLOBAL#local-tags-year#2025" }],
      }],
      metadata: { count: 1, totalHits: 385 },
    }));
    const archiveRecord = page.records[0]!;
    const detail = `<script type="application/json">${JSON.stringify({
      data: {
        items: [{
          fields: {
            itemHeading: "CVE-2025-12001 - Security issue in an AWS service",
            itemLongLoc: "<p><b>Bulletin ID:</b> 2025-042-AWS</p><p><br><b>Description:</b></p><p>An authorization issue affects Amazon Bedrock.</p>",
          },
        }],
      },
    })}</script>`;
    const parsed = parseAwsSecurityBulletinArchiveDetail(
      detail,
      archiveRecord,
      "https://aws.amazon.com/api/dirs/items/search",
    );

    expect(page.total).toBe(385);
    expect(archiveRecord).toMatchObject({
      identity: "2025-042-AWS",
      title: "CVE-2025-12001 - Security issue in an AWS service",
      link: "/security/security-bulletins/2025-042-aws/",
      published: "2025-03-14T18:00:00Z",
    });
    expect(parsed).toMatchObject({
      identity: "2025-042-AWS",
      publishedAt: "2025-03-14T18:00:00.000Z",
      sourceUrl: "https://aws.amazon.com/security/security-bulletins/2025-042-aws/",
      products: [{ name: "Amazon Bedrock" }],
    });
    expect(parsed?.description).toContain("Amazon Bedrock");
    expect(hasExplicitAwsAiProductEvidence("CVE-2025-12002 - Amazon S3 issue")).toBe(false);
    expect(() => parseAwsSecurityBulletinArchivePage("<html>unavailable</html>"))
      .toThrow("invalid JSON");

    const legacyPage = parseAwsSecurityBulletinArchivePage(JSON.stringify({
      items: [{
        item: {
          name: "aws-2009-003",
          additionalFields: {
            namePerson: "AWS-2009-003",
            title: "UDP traffic to EC2 instances",
            ctaLink: "https://aws.amazon.com/security/security-bulletins/udp-traffic-to-ec2-instances/",
            date: "2009-10-13",
            publishedDate: "2019-10-09T11:13:00Z",
          },
        },
      }],
      metadata: { count: 1, totalHits: 385 },
    }));
    expect(legacyPage.records[0]).toMatchObject({
      identity: "AWS-2009-003",
      published: "2009-10-13",
    });
    const revisionPage = parseAwsSecurityBulletinArchivePage(JSON.stringify({
      items: [{
        item: {
          name: "aws-2020-002v2",
          additionalFields: {
            namePerson: "AWS-2020-002v2",
            title: "Container Networking Security Issue",
            ctaLink: "/security/security-bulletins/AWS-2020-002/",
            date: "2020-07-10",
            publishedDate: "2020-07-10T11:08:00Z",
          },
        },
      }],
      metadata: { count: 1, totalHits: 1 },
    }));
    expect(revisionPage.records[0].identity).toBe("AWS-2020-002");
  });

  it("filters broad MSRC RSS only when the record names a supported AI product", () => {
    const feed = `<rss><channel>
      <item>
        <title>CVE-2026-20001 Azure OpenAI Service Elevation of Privilege</title>
        <link>https://msrc.microsoft.com/update-guide/vulnerability/CVE-2026-20001</link>
        <guid>CVE-2026-20001</guid>
        <pubDate>Wed, 04 Feb 2026 08:00:00 -0800</pubDate>
        <description><![CDATA[An authorization issue affects Azure OpenAI Service in version 2026-01.]]></description>
      </item>
      <item>
        <title>CVE-2026-20002 Azure Portal issue</title>
        <link>https://msrc.microsoft.com/update-guide/vulnerability/CVE-2026-20002</link>
        <guid>CVE-2026-20002</guid>
        <pubDate>Wed, 04 Feb 2026 08:00:00 -0800</pubDate>
        <description><![CDATA[An Azure Portal issue.]]></description>
      </item>
    </channel></rss>`;
    const records = parseSecurityAdvisoryFeed(
      "microsoft_security_advisories",
      feed,
      "https://api.msrc.microsoft.com/update-guide/rss",
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      identity: "CVE-2026-20001",
      publishedAt: "2026-02-04T16:00:00.000Z",
      severity: null,
      cves: ["CVE-2026-20001"],
      sourceUrl: "https://msrc.microsoft.com/update-guide/vulnerability/CVE-2026-20001",
      products: [expect.objectContaining({ name: "Azure OpenAI" })],
    });
  });

  it("matches only explicit provider products, mapped services, or mapped model IDs", () => {
    const advisory: NormalizedSecurityAdvisory = {
      identity: "AWS-2026-1",
      title: "Amazon Bedrock issue",
      description: "Amazon Bedrock and custom-model-7 have the issue.",
      publishedAt: null,
      updatedAt: null,
      severity: null,
      cves: [],
      products: [{ name: "Amazon Bedrock", versions: [] }],
      sourceUrl: "https://aws.amazon.com/security/security-bulletins/",
      fingerprint: "revision-1",
    };
    expect(resolveAdvisoryApplicability(advisory, "aws-bedrock", [])).toEqual({
      applicability: "mapped",
      applicabilityEvidence: "Provider product mapping: Bedrock",
    });
    expect(resolveAdvisoryApplicability({
      ...advisory,
      products: [{ name: "Strands Agents", versions: [] }],
    }, "aws-bedrock", [{ serviceName: "Strands Agents", modelIds: [] }])).toEqual({
      applicability: "mapped",
      applicabilityEvidence: "Workspace service mapping: Strands Agents",
    });
    expect(resolveAdvisoryApplicability(advisory, "aws-bedrock", [
      { serviceName: "Production model", modelIds: ["custom-model-7"] },
    ])).toMatchObject({ applicability: "mapped" });
    expect(resolveAdvisoryApplicability({
      ...advisory,
      products: [{ name: "Kiro", versions: [] }],
      title: "Kiro issue",
      description: "A Kiro issue.",
    }, "aws-bedrock", [])).toEqual({
      applicability: "unknown",
      applicabilityEvidence: null,
    });
  });

  it("reports malformed or unavailable feeds instead of treating them as empty", () => {
    expect(() => parseSecurityAdvisoryFeed(
      "microsoft_security_advisories",
      "<html>Service unavailable</html>",
      "https://api.msrc.microsoft.com/update-guide/rss",
    )).toThrow("invalid RSS or Atom document");
    expect(() => parseSecurityAdvisoryFeed(
      "unsupported",
      "<rss><channel /></rss>",
      "https://example.test/feed",
    )).toThrow("Unsupported security advisory source type");
  });
});
