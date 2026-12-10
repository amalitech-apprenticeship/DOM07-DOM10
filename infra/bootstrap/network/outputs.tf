output "vpc-id" {
  value = aws_vpc.this.id
}

output "jenkins-subnet-id" {
  value = aws_subnet.jenkins-subnet.id
}

output "app-subnet-id" {
  value = aws_subnet.app-subnet.id
}