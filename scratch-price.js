import http from 'http';

http.get('http://localhost:3000/api/chain', (res) => {
  let data = '';
  res.on('data', chunk => data += chunk);
  res.on('end', () => {
    try {
      const chain = JSON.parse(data);
      const strike = chain.find(s => s.strike === 24350);
      console.log(JSON.stringify(strike, null, 2));
    } catch (e) {
      console.error(e);
    }
  });
}).on('error', console.error);
