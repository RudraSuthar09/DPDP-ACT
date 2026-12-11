# =============================================================================
# Client software releases (DPDP Platform app + DPDP Gateway updates).
#
# ONE small S3 bucket, created only when var.enable_client_releases = true
# (default false, so an ordinary plan/apply of the existing stack is
# unchanged). Nothing else: no CloudFront, no server, no database. The
# release workflow (.github/workflows/client-release.yml) uploads to it; the
# installed apps download from it over HTTPS.
#
#   s3://<bucket>/client-releases/stable/manifest.json         signed release manifest (published last)
#   s3://<bucket>/client-releases/manifests/<sequence>.json    every manifest ever published (audit)
#   s3://<bucket>/client-releases/packages/<component>/<ver>/  update packages (immutable)
#   s3://<bucket>/client-releases/installers/                  full installers for new customers
#
# Public READ of client-releases/* only: the contents are signed installers
# and a signed manifest, nothing secret; clients verify the RSA signature and
# SHA-256 before installing anything, so a read-only public bucket is safe.
# Writing needs the publisher policy (../iam/client-release-publisher-policy.json).
#
# Cost: S3 Standard storage (~$0.025/GB-month; a release is ~200-300 MB) and
# data transfer out (first 100 GB/month free across the account, then
# ~$0.114/GB). Noncurrent object versions expire after 90 days.
# =============================================================================

variable "enable_client_releases" {
  description = "Create the client-release bucket (S3) used by in-app software updates."
  type        = bool
  default     = false
}

variable "client_releases_bucket" {
  description = "Name of the client-release bucket. Must match client-updates/release-config.json and client-release.yml."
  type        = string
  default     = "dpdp-client-releases-160895053784"
}

resource "aws_s3_bucket" "client_releases" {
  count  = var.enable_client_releases ? 1 : 0
  bucket = var.client_releases_bucket

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "client_releases" {
  count  = var.enable_client_releases ? 1 : 0
  bucket = aws_s3_bucket.client_releases[0].id
  rule {
    object_ownership = "BucketOwnerEnforced" # ACLs disabled; access is by policy only
  }
}

resource "aws_s3_bucket_versioning" "client_releases" {
  count  = var.enable_client_releases ? 1 : 0
  bucket = aws_s3_bucket.client_releases[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "client_releases" {
  count  = var.enable_client_releases ? 1 : 0
  bucket = aws_s3_bucket.client_releases[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "client_releases" {
  count  = var.enable_client_releases ? 1 : 0
  bucket = aws_s3_bucket.client_releases[0].id
  rule {
    id     = "expire-noncurrent-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }
}

# Public ACLs stay blocked; only the bucket policy below grants public read.
resource "aws_s3_bucket_public_access_block" "client_releases" {
  count                   = var.enable_client_releases ? 1 : 0
  bucket                  = aws_s3_bucket.client_releases[0].id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = false
  restrict_public_buckets = false
}

resource "aws_s3_bucket_policy" "client_releases" {
  count      = var.enable_client_releases ? 1 : 0
  bucket     = aws_s3_bucket.client_releases[0].id
  depends_on = [aws_s3_bucket_public_access_block.client_releases]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "PublicReadOfSignedClientReleases"
        Effect    = "Allow"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.client_releases[0].arn}/client-releases/*"
      },
      {
        Sid       = "HttpsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.client_releases[0].arn, "${aws_s3_bucket.client_releases[0].arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }
    ]
  })
}

output "client_releases_base_url" {
  value       = var.enable_client_releases ? "https://${var.client_releases_bucket}.s3.${var.aws_region}.amazonaws.com/client-releases/" : null
  description = "Must equal baseUrl in client-updates/release-config.json."
}
