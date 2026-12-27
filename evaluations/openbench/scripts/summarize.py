#!/usr/bin/env python3
"""Summarize OpenBench results JSONL rows with cost from usage_raw."""
import json, sys, os
from collections import defaultdict

def load(paths):
    rows=[]
    for p in paths:
        for line in open(p):
            line=line.strip()
            if line:
                rows.append(json.loads(line))
    return rows

def cost_of(r):
    ur=r.get("usage_raw")
    if not isinstance(ur,list): return None
    vals=[]
    for u in ur:
        if isinstance(u,dict):
            c=u.get("cost") or {}
            if isinstance(c,dict) and isinstance(c.get("total"),(int,float)):
                vals.append(c["total"])
    return round(sum(vals),6) if vals else None

def main():
    paths=sys.argv[1:]
    rows=load(paths)
    # If duplicate (harness, model, task, trial) rows exist, keep the last one.
    dedup={}
    for r in rows:
        key=(r.get("harness"),r.get("model"),r.get("task"),r.get("trial"))
        dedup[key]=r
    rows=list(dedup.values())
    print(f"{'harness':9} {'model':20} {'task':16} {'ok':5} {'done':5} {'checker':7} {'tokens':>8} {'turns':>5} {'wall_s':>8} {'cost':>9}")
    print("-"*100)
    for r in sorted(rows,key=lambda x:(x.get('harness',''),x.get('model',''),x.get('task',''),x.get('trial',0))):
        print(f"{str(r.get('harness')):9} {str(r.get('model')):20} {str(r.get('task')):16} {str(r.get('success')):5} {str(r.get('completed')):5} {str(r.get('checker_exit')):7} {str(r.get('tokens')):>8} {str(r.get('turns')):>5} {str(r.get('wall_time_s')):>8} {str(cost_of(r)):>9}")
    print("\nBy harness/model (clean = completed and checker pass; timeout_pass = checker pass but not completed):")
    groups=defaultdict(list)
    for r in rows: groups[(r.get('harness'),r.get('model'))].append(r)
    for k,rs in sorted(groups.items()):
        clean=sum(1 for r in rs if r.get('success') and r.get('completed'))
        tp=sum(1 for r in rs if r.get('success') and not r.get('completed'))
        n=len(rs)
        toks=[r['tokens'] for r in rs if isinstance(r.get('tokens'),(int,float))]
        walls=[r['wall_time_s'] for r in rs if isinstance(r.get('wall_time_s'),(int,float))]
        costs=[cost_of(r) for r in rs if cost_of(r) is not None]
        print(f"  {k[0]:9} {k[1]:20} clean={clean}/{n} timeout_pass={tp}/{n} tokens={sum(toks) if toks else None} wall_s={round(sum(walls),1) if walls else None} cost={round(sum(costs),6) if costs else None}")

if __name__=='__main__':
    main()
