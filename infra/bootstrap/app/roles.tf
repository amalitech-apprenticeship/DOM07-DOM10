resource "aws_iam_role" "app" {
  name = "app-server-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "app_logs"{
  name = "app-write-container-logs"
  role = aws_iam_role.app.id
    policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.app_server_logs.arn}:*"
    }]
  })
}

resource "aws_iam_instance_profile" "app" {
  name = "app-server-profile"
  role = aws_iam_role.app.name
}