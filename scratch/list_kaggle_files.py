import kagglehub

# Dataset ID
dataset_id = "darshshah1010/nifty50-f-and-o-historical-data-filtered"

# Download and get path
path = kagglehub.dataset_download(dataset_id)
print(f"Dataset downloaded to: {path}")

# List files
import os
for root, dirs, files in os.walk(path):
    for file in files:
        print(os.path.join(root, file))
