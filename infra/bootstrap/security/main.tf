data "aws_caller_identity" "current" {}

resource "aws_s3_bucket" "cloud_trail" {
  bucket        = "cloud-trail-logs-${data.aws_caller_identity.current.account_id}"
  force_destroy = true #making it easier on myself for cleanup, but not recommended for production
}

resource "aws_s3_bucket_public_access_block" "cloud_trail" {
  bucket = aws_s3_bucket.cloud_trail.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "cloud_trail" {
  bucket = aws_s3_bucket.cloud_trail.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "cloud_trail" {
  bucket = aws_s3_bucket.cloud_trail.id

  rule {
    id     = "expire-logs"
    status = "Enabled"
    filter {
    }

    expiration {
      days = 30
    }
  }
}

resource "aws_s3_bucket_policy" "cloud_trail" {
  bucket = aws_s3_bucket.cloud_trail.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "CloudTrailAclCheck"
        Effect    = "Allow"
        Principal = { Service = "cloudtrail.amazonaws.com" }
        Action    = "s3:GetBucketAcl"
        Resource  = aws_s3_bucket.cloud_trail.arn
      },
      {
        Sid       = "CloudTrailWrite"
        Effect    = "Allow"
        Principal = { Service = "cloudtrail.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.cloud_trail.arn}/AWSLogs/${data.aws_caller_identity.current.account_id}/*"
        Condition = { StringEquals = {
          "s3:x-amz-acl" = "bucket-owner-full-control"
        "aws:SourceArn" = "arn:aws:cloudtrail:eu-west-1:${data.aws_caller_identity.current.account_id}:trail/cloud-trail" } }
      }
    ]
  })
}


resource "aws_cloudtrail" "cloud_trail" {
  name                          = "cloud-trail"
  s3_bucket_name                = aws_s3_bucket.cloud_trail.bucket
  include_global_service_events = true
  is_multi_region_trail         = true
  enable_logging                = true
  enable_log_file_validation    = true
  depends_on                    = [aws_s3_bucket_policy.cloud_trail]
}
