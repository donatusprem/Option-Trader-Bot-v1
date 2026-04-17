$tradeData = @{
    symbol = "NFO:NIFTY2642124350CE"
    premium = 137.25
    lots = 1
} | ConvertTo-Json

Invoke-RestMethod -Uri "http://localhost:3000/api/trade/inject" -Method Post -Body $tradeData -ContentType "application/json"
