import asyncio

from graph import build_graph
from langchain_core.messages import HumanMessage
from langgraph.checkpoint.memory import MemorySaver


async def main():
    graph = build_graph(MemorySaver())
    config = {"configurable": {"thread_id": "test-1"}}
    result = await graph.ainvoke(
        {"messages": [HumanMessage(content="Glebe 这个郊区的教育水平怎么样？")]},
        config,
    )
    print(result["messages"][-1].content)


if __name__ == "__main__":
    asyncio.run(main())
